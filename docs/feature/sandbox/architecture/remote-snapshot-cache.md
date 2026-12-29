# 远端 snapshot Before cache

E2B、OpenSandbox 与 Instabox 把 before 前缀发布为远端 snapshot，Docker 把它提交为本机镜像。四者都以 `RunPrepared` 能力进入 Run 级准备图，共用本页的协议与账本。
正文的“snapshot”包括 Docker 的本机镜像；只适用于云账号的规则会写明“远端”。
本页定义 core 拥有的远端 snapshot 协议、Provider 交出的原语、Run 级节点结算，以及各 Provider 的身份与捕获差异。
BeforeCacheKey、能力分类与降级的通用规则在 [Before cache](before-cache.md)；准备图的时序在 [三方准备时序](lifecycle.md#before-缓存的运行时序)；账本的表结构在 [Data Model](../data-model.md#远端-snapshot-账本)。

## 服务的用户故事

| 故事 | 本页的回答 |
|---|---|
| [RUN-9](../../../user-story.md) 第一次运行就只准备一次 | 准备归 Run：相同 BeforeCacheKey 在一个 Run 内只准备一次，Attempt 派发后都从同一份 snapshot 创建实例 |
| [RUN-10](../../../user-story.md) 改了一步准备，只重做这一步及之后 | 每个 action 一个节点、一份 snapshot；未变化的最长前缀继续命中 |
| [OPS-6](../../../user-story.md) 准备结果出问题只变慢，不出错 | 只有 author action 失败让配对失败；其余故障都让节点降级，配对在 Attempt 内真实执行 |
| [OPS-7](../../../user-story.md) 云账号里不留来历不明的快照 | 每份 NiceEval 发起的 snapshot 在请求前登记；结果不确定的请求按名字回收；按 domain 隔离；从不删除用户声明的 Base |
| [OPS-8](../../../user-story.md) 换云服务不用改准备写法 | 同一份 before 声明在所有 Provider 上运行；`niceeval exp --dry=steps` 显示 `run-prepared` |

## 为什么由 Run 准备

远端 Provider 按实例时长和配额计费。若准备归各自 Attempt，第一次运行的 N 个并发 Attempt 都会 miss 并真实执行同一段 before：一个发布，其余因 publication 竞争继续 uncached。命中只发生在下一次 Invocation，正好错过 RUN-9。

本地 Docker 不按时长计费，但并发重复准备同样占满 CPU、磁盘与下载带宽，所以走同一条路径。

四个 Provider 都满足 `RunPrepared` 的条件：snapshot 一经 Ready 即不随源实例变化；staging 可以从 exact Base 或父 snapshot 创建；每个 consumer 从 snapshot 创建独立实例，不共享可写状态。

### 一次 Invocation 一份准备

一次 Invocation 常常同时运行多个 Experiment，每个 Experiment 落成自己的 Record Run。这些 Run 共用同一份准备状态：

- 准备图按完整 BeforeCacheKey 跨 Experiment 合并，相同 key 在整个 Invocation 里只准备一次。
- 账本视图、`run` hold、lease 与节点结算都归这份共享准备，不按 Record Run 拆分。任一 Run 的配对都能消费共享准备持有的 artifact。
- `run` hold 在依赖它的全部配对（不论属于哪个 Run）完成交接后释放；Invocation 结束或取消时一并释放。
- 每个节点只显示一条 activity，写明正在做什么和多少个 Attempt 在等它。失败诊断写入每个受影响的 Run；运行输出只报一次根因。

不同 Invocation 之间仍是普通的竞争，按[发布与竞争](#发布与竞争)处理。

## 协议归 core，Provider 只交原语

账本、lease 与接管、artifact 标记的写入与校验、挂载与敏感字节检查、quiesce、consumer 回退和回收对四个 Provider 完全相同，由 core 实现一次（[T-6](../../../taste.md#t-6)）。Provider 只交出 `BeforeCacheSnapshotDriver`。driver 不声明自己是谁：账本的 `provider` 列取 core 传入的 `BeforeCachePreparationContext.providerId`，即 Provider module 的 `id`；账本像其它 Provider 账本一样经 `userDatabaseHost` 打开，新增一个远端 Provider 不需要改 core 的类型或账本 schema（[T-3](../../../taste.md#t-3)）。core 用 `remoteSnapshotPreparer(driver)` 把它变成（`continuesStaging` 取 driver 的 `sourceUsableAfterSnapshot`） [`BeforeCachePreparer`](before-cache.md#provider-能力)：

```typescript
interface BeforeCacheSnapshotDriver<Plan> {
  /** snapshot 保存的内容。core 据此检查挂载并决定是否执行 sync。 */
  readonly preserves: {
    /** 会被完整保存的可写挂载点，至少包含 `/`。 */
    readonly disks: readonly string[];
    /** 是否同时保存内存与进程。 */
    readonly memory: boolean;
  };
  /** snapshot Ready 后源实例是否仍可继续执行命令。为 true 时一条 miss 链可在同一个 staging 上连续推进。 */
  readonly sourceUsableAfterSnapshot: boolean;
  /** 从发出请求起，按名称查无对象时可确认收账前的最短窗口。 */
  readonly snapshotSettleMs: number;
  /**
   * 把声明解析成不可变 Base 与账号域。不得创建或修改远端资源；Docker 可以拉取本机没有的镜像。
   * Base 由本次 Invocation 构建时，从 `builds` 取得它的确切身份。
   */
  readonly resolveBase: (
    plan: Plan,
    builds: ReadonlyMap<BuildKey, JsonValue>,
  ) => Effect.Effect<BeforeCacheSnapshotTarget | BeforeCacheIneligible, BeforeCacheSnapshotError>;
  /** 从 snapshot 创建实例。实例归调用方 Scope，Scope 关闭时删除。 */
  readonly createFromSnapshot: (
    plan: Plan,
    snapshotId: string,
    context: SandboxRuntimeMaterializeContext,
  ) => Effect.Effect<MaterializedSandboxCase, BeforeCacheSnapshotError, Scope.Scope>;
  /** 以给定名称和可选展示元数据发起 snapshot 并等待 Ready。 */
  readonly createSnapshot: (
    plan: Plan,
    source: MaterializedSandboxCase,
    name: string,
    metadata?: BeforeCacheSnapshotMetadata,
  ) => Effect.Effect<BeforeCacheSnapshotCreated, BeforeCacheSnapshotError>;
  /** 按名称精确查询，不按前缀扫描。 */
  readonly findSnapshot: (
    plan: Plan,
    name: string,
  ) => Effect.Effect<BeforeCacheSnapshotFound, BeforeCacheSnapshotError>;
  /** `in-use` 表示用户自己的容器仍在使用它；登记保留，下次再试。 */
  readonly deleteSnapshot: (
    plan: Plan,
    snapshotId: string,
  ) => Effect.Effect<"deleted" | "absent" | "in-use", BeforeCacheSnapshotError>;
  /** 见 [Before cache · 声明即实现](before-cache.md#声明即实现) 的同名成员。 */
  readonly baseGroup?: (plan: Plan) => string;
  /** 在宿主侧检查实例的文件与配置是否含有已知敏感字节；省略时 core 在实例内用 Node.js 扫描。 */
  readonly containsSensitive?: (
    plan: Plan,
    source: MaterializedSandboxCase,
    values: readonly string[],
  ) => Effect.Effect<boolean, BeforeCacheSnapshotError>;
  /** 实例是否仍存在；查询失败必须报错，不能当作不存在。省略时失联的 `sandbox` hold 一直保留。 */
  readonly instanceExists?: (
    plan: Plan,
    instance: { readonly sandboxId: string | undefined; readonly snapshotId: string },
  ) => Effect.Effect<boolean, BeforeCacheSnapshotError>;
}

interface BeforeCacheSnapshotTarget {
  readonly _tag: "Resolved";
  /** 服务与账号的不可逆摘要，算法见各 Provider 一节。 */
  readonly executionDomainId: string;
  /** 不可变 Base 身份，进入 BeforeCacheKey。 */
  readonly baseIdentity: string;
  /** 作者声明的 Base 引用（template 名、image repository、snapshot ID），只用于 replacement scope。 */
  readonly baseReference: string;
  readonly keyScope: BeforeCacheKeyScope;
}

type BeforeCacheIneligible = {
  readonly _tag: "Ineligible";
  readonly code: BeforeCacheUnsupportedCode;
  readonly reason: string;
};

type BeforeCacheSnapshotCreated =
  | { readonly _tag: "Ready"; readonly snapshotId: string }
  /** 服务在受理前明确拒绝（例如配额）且没有创建任何对象。 */
  | { readonly _tag: "Rejected"; readonly reason: string };

type BeforeCacheSnapshotFound =
  | { readonly _tag: "Ready"; readonly snapshotId: string }
  | { readonly _tag: "Failed"; readonly snapshotId: string }
  | { readonly _tag: "Pending" }
  | { readonly _tag: "Absent" };
```

`createSnapshot` 只有在服务明确拒绝、确定没有创建对象时才返回 `Rejected`。请求一旦可能已被受理，后续失败、超时或响应歧义都是 `BeforeCacheSnapshotError`，core 按[结果不确定的请求](#结果不确定的请求)回收。

Provider module 声明能力时同时交出 driver，二者不能分开出现：

```typescript
beforeCache: {
  _tag: "RunPrepared",
  coverage: "sandbox",
  preparer: remoteSnapshotPreparer(e2bSnapshotDriver),
}
```

## core 的捕获步骤

一个节点从 miss 到发布：

```text
lookup miss
  -> reserve: preparing 行 + 自己的 lease
  -> staging: 父节点连续推进的 staging，或从 Base / 父 snapshot 新建
  -> staging ready 后再次 resolveBase，确认 Base 未变
  -> 执行本节点的一个 before action
  -> 本节点不是发布点：不写标记、不 snapshot，把 staging 直接交给唯一子节点
  -> 写 artifact 标记 -> 挂载与敏感字节检查 -> quiesce
  -> createSnapshot(name = niceeval-<owner>-<step>-<shortId>, metadata)
  -> publish：ready 行 + Run 持有的 hold
  -> 有一个子节点要继续时交给它，否则删除 staging
```

- **artifact 标记**：core 以 root 写入 `/var/lib/niceeval/before-cache-artifact.json`，内容只有 `artifactId` 与 `beforeCacheKey`。每个从 snapshot 创建的实例先读取它，与账本登记比较，证明实例来自预期的 artifact。完整声明只保存在账本的 `declaration_json`，不再复制进 snapshot。
- **挂载**：staging 初始化时 core 读取 `/proc/self/mountinfo`，保存可写挂载集合；capture 前再次读取。新增的可写挂载不在 `preserves.disks` 内时，节点结算为 `degraded`，原因 `mounted-state`。
- **敏感字节**：已知敏感字节在 staging 中非空时不发布，原因 `sensitive-state`；credential overlay、外部会话与 command barrier 之后的状态不进入 snapshot。
- **quiesce**：当前 action 的前台进程都已退出；`preserves.memory` 为 false 时以 root 执行 `sync`；从 `sync` 到 snapshot Ready，core 不向 staging 发送命令。NiceEval 只承诺 crash consistency。仍在写盘、或依赖进程内存才能保持结果的后台服务，必须在 command barrier 之后启动。
- **Base 确认**：staging ready 后 core 再调用一次 `resolveBase`。结果与计算 key 时不同，节点结算为 `degraded`，原因 `base-image-unverified`。
- **Docker images**：确定性 before action 可以把要复用的 images 导出成磁盘上的归档，并停止自己的 daemon、卸载私有临时 data-root；恢复后由不缓存的 command 启动独立 daemon 并导入。core 不复制正在写入的 data-root，也不替作者推断 registry、tag 或启动逻辑。
- staging 使用 Provider 声明的寿命，不套用 Attempt 剩余时限。同一节点的 staging 与 consumer 不同时存在。

### 同一个 staging 连续推进

`sourceUsableAfterSnapshot` 为 true 的 Provider（Docker、E2B、Instabox）在一个节点发布后，把 staging 交给它的一个子节点继续执行下一个 action，不新建实例。子节点按规范化 BeforeCacheKey 排序后取第一个；其余子节点从刚发布的 snapshot 新建 staging。继续推进的 staging 占用同一个准备并发额度。

Instabox 的 live snapshot 不停止源 Machine，driver 必须声明 `sourceUsableAfterSnapshot: true`。若真实服务证明某类 snapshot 之后源实例不可再执行命令，driver 只对该情形回退到新建 staging，并保留可复现证据；不能整体关闭连续推进。

冷启动 `Base → 1 → 2`：Docker、E2B 与 Instabox 创建一个 staging；OpenSandbox 创建两个 staging。发布几份 snapshot 由[发布点](before-cache.md#发布点)决定。

节点在发布前降级或失败时，staging 不再继续推进，后代节点按[节点结算](#run-级节点结算)处理。

## 消费：从 snapshot 创建实例

Runner 创建 staging 与 consumer 都经过 core 的 `materializeFrom`，Provider 的 `materialize` 不调用任何缓存协议。`source` 为 `Base` 时，core 通过 `context.materializeBase` 创建实例，保存初始挂载集合并再次确认 Base；`source` 为 `Artifact` 时执行：

1. 在账本登记 `sandbox` hold，然后调用 `createFromSnapshot`。
2. 实例 ready 后校验 artifact 标记与账本登记一致。
3. snapshot 已不存在、实例创建或初始化失败、或标记不一致时，回收已创建的实例并释放 hold。用 Provider 的 Base `materialize` 最多创建一次干净实例。验证出标记不一致时把 artifact 改为 `deleting`；其余恢复失败只在本 Run 内标记该 artifact 为不可用。

返回值携带这次恢复的结果：

```typescript
type BeforeCacheStart =
  | { readonly _tag: "Restored" }
  | {
      readonly _tag: "FellBackToBase";
      readonly reason: string;
      readonly causes?: readonly { readonly code: string; readonly summary: string }[];
    };
```

- consumer 收到 `FellBackToBase` 后，Attempt 真实执行全部 before。每个 eligible action 的反馈为 `degraded`，并带 `cache-degraded` diagnostic。诊断记录选中的 artifact、失败阶段与回放的 action。一次恢复失败影响多个 action 时，每条诊断携带相同的安全原因并注明受影响数。Attempt Show 保留这些原因和已产生的发布诊断。
- `FellBackToBase.reason` 是具名原因，不能把几种情况合成一句。消费前的检查各有自己的原因：

| 原因 | 说明 |
|---|---|
| `ledger-disabled` | 本次准备已对该 domain 停用账本 |
| `artifact-unavailable` | 本次准备已把该 artifact 标为不可用 |
| `artifact-missing` | 账本没有这一行，或行里没有 snapshot ID |
| `hold-missing` | 共享准备没有持有该 artifact 的 `run` hold |
| `domain-mismatch` | artifact 的 execution domain 与当前不同 |
| `key-mismatch` | 账本行的 BeforeCacheKey 与要消费的不同 |
| `snapshot-gone` | Provider 的 snapshot 查询证实快照不存在 |
| `snapshot-restore-failed` | 创建或初始化失败，或未能验证快照可用 |
| `marker-mismatch` | 实例上的 artifact 标记与账本不一致 |

`hold-missing` 出现时说明准备与消费的归属不一致，是缺陷而不是正常降级。
- 子节点的 staging 收到 `FellBackToBase` 时，干净实例缺少父前缀的结果。core 停止当前节点并删除该 staging，节点结算为 `degraded`。Run 和受影响的 Attempt 诊断均保留安全原因。

## Run 级节点结算

| 终态 | 触发 | 对后代与目标配对 |
|---|---|---|
| `hit` | lookup 找到 ready artifact | 子节点可从它创建 staging |
| `prepared` | snapshot Ready 并发布 | 同上 |
| `degraded` | 其余所有不能发布的情形，见下表 | 后代不做远端 I/O，直接 `degraded` |
| `failed` | author action 在 staging 中失败 | 后代 `failed`；依赖它的配对在派发前失败 |

`degraded` 的原因：

| 原因 | 说明 |
|---|---|
| `eligibility-failed` | `resolveBase` 失败 |
| `ledger-unavailable` | 账本读写失败。本 Run 对该 `(provider, execution_domain_id)` 不再做任何远端缓存操作 |
| `staging-failed` | staging 创建失败 |
| `parent-unavailable` | 子节点的 staging 回退到 Base |
| `base-image-unverified` | staging 的 Base 与计算 key 时不同 |
| `mounted-state` / `sensitive-state` | 不能发布的状态 |
| `snapshot-rejected` | 服务在受理前拒绝 |
| `snapshot-uncertain` | snapshot 请求可能已被受理但没有得到 Ready |
| `lease-lost` | 失去 `preparing` 行的 lease |
| `agent-install-failed` | [Agent 派生节点](#agent-派生节点)的安装或复检失败 |

每条 `degraded` 诊断在原因之后带上安全的失败摘要，并按原因归类真实来源：
`ledger-unavailable` 用于运行时的账本读写失败，诊断带已分类的 UserDatabase 失败消息。
启动时发现旧库格式按 [Invocation 预检](../data-model.md#user-database-preflight) 拒绝运行。
读取 staging 实例状态（挂载信息、标记文件）失败属于 `staging-failed`，不能记为账本不可用。
同一 Run 内账本失败只需修复一次，结束页与 `exp --json` 对同一 `(provider, execution_domain_id)` 的账本失败聚合为一条 Run 级诊断，后代节点仍记 `parent-unavailable`。

只有 author action 失败才让配对失败：同一 action 在 Attempt 内也会以同样方式失败，提前结算省掉一批注定失败的实例（[T-5](../../../taste.md#t-5)）。其余原因都只说明缓存这次帮不上忙；Provider 若真的不可用，Attempt 会在创建自己的实例时以自己的错误失败。

目标配对按自己的链结算：

- 链上全部节点 `hit` 或 `prepared` 时，消费终端节点的 artifact，`satisfiedActionCount` 等于链深度。
- 链上出现 `degraded` 时，消费它之前最深、在本 Run 内仍可用的 `hit` / `prepared` 节点；之后的 eligible action 在 Attempt 内真实执行，反馈为 `degraded`。没有可用祖先时，从 Base 开始。
- 降级配对不在 Attempt 内做 lookup 或 capture，避免变成 N 个 Attempt 各自竞争。

`resolveBase` 返回 `Ineligible` 的配对不进入准备图，Attempt 按 `unsupported` 真实执行。

## Agent 派生节点

内置 coding Agent 的 staged payload 上百 MB。Agent install 排在全部 before 之后，不在 before 前缀里；没有派生节点时，每条 Attempt 都要重新上传、解压一次，作者只好在 before 里手工预装同一版 CLI，维护第二份版本声明（[T-33](../../../taste.md#t-33)、[T-36](../../../taste.md#t-36)）。
派生节点是[Agent install](../../adapters/architecture/agent-install.md#构建期与运行时的关系)允许的“带 Agent identity 的派生 cache”：它只让 探测 首测命中，不改变安装循环、Attempt 身份或结果。

- **位置**：配对的准备链（[core 的捕获步骤](#core-的捕获步骤)）之后追加一个节点，父节点是链上最后一个 eligible 节点；链为空时父节点是 Base。链在第一个 opaque action 处截断，派生节点接在截断点之前，不接在 opaque action 之后。
- **条件**：配对的每条 install 声明都配到 installer，installer 是 `staged` 模式并带内部 cache-safe 标记；其中任一条不满足时不追加派生节点，配对照常在 Attempt 内安装。第三方 installer 与 `verify-only` 模式不参与。
- **身份**：`AgentDerivedKey = hash(父节点 BeforeCacheKey 或 Base 身份, 计划 target platform/libc, 按声明顺序的 install identity 与 installer identity/revision/installMode, 当前缓存格式)`。它不读取 before 之后的 opaque action、credential value 或 Agent runtime before；它不进入任何 Attempt、config 或 input identity。
- **准备**：在父节点的 staging 上（可连续推进时沿用，否则从父 snapshot 新建）按声明顺序执行与 `agent.install` 相同的 install 循环：探测、未命中时用 Run 级已准备的 staged payload 安装、复检。复检通过后照常写 artifact 标记、做挂载与敏感字节检查、quiesce 并发布可读名称 `niceeval-<owner>-<step>-<shortId>`。
- **结算**：派生节点没有 author action，安装或复检失败都只结算为 `degraded`，原因 `agent-install-failed`，配对消费父节点，Attempt 内的安装循环按原样报告真实失败。不会因派生节点失败而让配对在派发前失败。
- **消费**：目标配对消费派生节点时，opaque action 及其后的 before 照常在 Attempt 内真实执行；`agent.install` 仍执行完整循环，探测命中，`niceeval.agent-install` 写入的安装事件注明命中来自派生节点（[T-31](../../../taste.md#t-31)）。opaque action 改动了 Agent 目录时，探测不命中，循环照常安装。
- **复用与回收**：派生节点与链上节点共用同一账本、hold、lease 与回收规则；`satisfiedActionCount` 不计入派生节点。

## Sandbox 复用

声明 `sandboxReuse: true` 的配对照常进入准备图，artifact 只在复用池创建实例时消费一次。复用实例承接的第一条 Attempt 报告 `hit`；同一实例上的后续 Attempt 真实执行全部 before，由作者写下的探测保持便宜（见 [Sandbox 复用](../library/reuse.md)）。实例不会因为缓存命中被替换，workdir 之外的状态与有意保留的后台服务按复用契约延续。

复用池按配对终端节点的 BeforeCacheKey 分组（没有可用节点时记为无前缀）：池里每个实例从同一个 artifact 创建，准备链不同的配对不进同一个池。复用实例的 Provider baseline 就是从 artifact 恢复后的状态，Attempt 之间的 reset 回到这里。Docker 与 E2B 支持 Sandbox 复用；OpenSandbox 与 Instabox 在规划时拒绝 `sandboxReuse: true`。

## 发布与竞争

lookup 与 reserve 在同一个写事务中完成，结果有三种：

- 已有 ready artifact：插入 `run` hold，按 `hit` 结算。
- 可以写入：分配 generation 并插入 `preparing` 行。
- 同一 `(provider, execution_domain_id, before_cache_key)` 已被其它进程以活跃 lease 持有：返回 busy。

busy 的节点等待对方结算，不在等待期间创建 staging。对方发布后，等待方重新执行同一个 lookup 与 reserve 写事务：读到 ready 时插入自己这份准备的 `run` hold，再按 `hit` 结算；不能沿用对方的结算结果而不持有 hold。对方放弃或 lease 过期后重新 reserve。等待受 Run 取消约束；期间 Run 反馈显示该节点正在等待其它运行。

**lease。** `preparing` 行的 lease 单次有效 2 分钟，持有者每 30 秒续期。续期以 `artifact_id`、`lease_token`、`state = 'preparing'` 与 `lease_until >= now` 为条件；条件不满足即失去 lease。失去 lease 的进程只删除自己的 staging，不发布、不删除 snapshot，也不再操作该行，节点结算为 `degraded(lease-lost)`。

**接管。** 发现过期的 `preparing` 行时，接管者先在一个写事务中比较旧 `lease_token` 与 `lease_until`，原子换上自己的 token 与新 lease。若 `requested_at` 为空，接管者可直接使用该预留。已有请求时调用 `findSnapshot(snapshot_name)`：

- `Ready`：以新 token 发布。
- `Pending`：续期并等待它结束。
- `Failed` 或 `Absent`：把该行改为 `deleting`（`snapshot_id` 为空），再重新 reserve。

**替换按声明方与位置。** 远端 snapshot 按实例存储计费，旧声明的 snapshot 不能一直留在账号里（OPS-7）。所以 replacement scope 不含 action 内容，只含每层的 action id、Base 引用，以及这一层的声明方：

```text
replacement scope = hash(provider, execution domain, baseReference,
                         step.positions, declaringOwner)
```

`declaringOwner` 是这一层 action 所在的 layer owner（`experiment:<id>`、`eval-group:<id>`、`eval:<id>` 或 `agent:<id>`）。同一个声明方修改某一步的命令、输入或 fingerprint 后，同一位置发布的新 artifact 取代旧的，旧的及其所有后代层都进入删除；template 以同名重建时同样取代旧 build 上的 snapshot。不同声明方即使用了同名 action、内容又不同，也各在自己的替换线上，互不取代。

BeforeCacheKey 不含声明方，内容相同的层仍共享同一份 artifact。共享 artifact 登记在首个发布它的声明方的替换线上：该声明方改了内容时会取代它，另一方下一次运行按 key 未命中，重新准备一次并登记在自己的线上，之后各自独立。声明方改名或删除后，它的旧替换线不再被取代，自动流程不会按年龄或名称猜测垃圾；用户可通过 [`niceeval sandbox cache ls` 与 `niceeval sandbox cache prune`](../cli.md#远端-snapshot-before-cache-库存与清理) 显式核对账本与回收陈旧或待删快照。

**可读名称与元数据。** `snapshot_name` 保持唯一与 ASCII 安全，只用小写字母、数字与连字符且不超过 63 字符，兼容 E2B、OpenSandbox 与 Instabox。有项目上下文时格式为 `niceeval-<project>-<owner>-<step>-<short8>`，省略时回退 `niceeval-<owner>-<step>-<short10>`。名称只由项目名（`package.json` 名称去 scope 或根目录名）、`declaringOwner`、终端 step id 与 `artifact_id` 前缀派生，绝不含 secret 或命令正文。

同项目快照按前缀自然归组；公共层按 Experiment 名区分，题级与派生层按 Eval 名区分。支持描述字段的 Provider（如 Instabox）同时写入结构化 `description`（含项目、声明方、步骤、Base 引用与短 key）。名称和描述只用于运维辨识与精确对账，不参与任何身份计算。

replacement scope 使用声明位置与声明方的实际内容摘要，不附算法编码版本。
账本只接受当前缓存格式；旧格式在 lookup 或发布之前明确拒绝，不尝试解释旧替换线。

**发布。** publish 要求同一 artifact、当前 lease token、lease 未过期且 snapshot ID 已确认，并在同一事务插入 `run` hold。同一 replacement scope 已有更大 generation 发布时，较小 generation 改为 `deleting`，不发布。新 generation 发布时，同 scope 中较小的 ready 改为 `deleting`；scope 由声明位置决定，旧 artifact 的后代层也在各自位置被新链取代。lookup 只返回 ready。

### 请求结算

尚未发出请求的预留在释放时直接改为 `deleted`。服务明确拒绝创建时，节点降级为 `snapshot-rejected`，当前持有者也直接结清预留。两种情况都没有远端对象，无需查询或删除快照。

### 结果不确定的请求

core 在发出 snapshot 请求之前，以当前 lease 写入 `requested_at`。`createSnapshot` 返回错误时，远端可能已经创建、或稍后才创建一份以账本 `snapshot_name` 命名的 snapshot。core 在同一事务把该行改为 `deleting`、`snapshot_id` 留空，节点结算为 `degraded(snapshot-uncertain)`。这份登记让它不会变成来历不明的快照（OPS-7）：回收时按名称查询再删除。

该节点的执行诊断保留 Provider 提供的安全原因，例如创建请求是否受理、最后观察到的状态与失败的查询步骤。

driver 等待 Ready 的预算独立于 `snapshotSettleMs`。Instabox 保持源 staging 到 Ready、终态失败、取消或预算耗尽。等待上限为 20 分钟，受源 Machine 剩余寿命和回收预留时间约束。达到上限时按不确定结果保留回收登记，并按节点结算从可用祖先或 Base 重放。

## 回收

**hold 的两种持有者。**

| 持有者 | 何时插入 | 何时释放 | 过期 |
|---|---|---|---|
| `run` | Run 级 lookup 命中或发布 | 依赖它的 Planned attempts 全部派发并登记 `sandbox` hold，或 Run 结束、取消 | `expires_at` 随 Run 心跳延后；过期即无效，任何进程可删除 |
| `sandbox` | staging 或 consumer 从 snapshot 创建实例之前 | Provider 确认该实例删除之后；`--keep-sandbox` 留下的现场不释放 | 不凭时钟过期；未确认释放时保守保留 artifact |

`run` hold 保护派发前的等待期，使外部新 generation 无法在派发前删除即将使用的 artifact；它不保护活实例，所以可以过期。`sandbox` hold 保护可能仍在运行的实例，只能由确认删除来释放。

**失联的 `sandbox` hold。** 进程被强杀时来不及确认删除，它的 hold 会一直保护 snapshot。Provider 提供 `instanceExists` 时，下一次使用同一 domain 的 Run 与 `niceeval sandbox cache prune` 逐条查询：

- 实例确认不存在时释放 hold。查询失败、实例已停止或仍是留存现场时都保留。
- hold 还没有写入实例 ID 时，存在不到 1 小时一律保留；超过 1 小时后，没有任何容器使用该 snapshot 才释放。

内置 Provider 中只有 Docker 提供这项查询。

**删除。** 每个使用某 `(provider, execution_domain_id)` 的 Run 在结束时处理一次该 domain 的 `deleting` 行，总数受 Run 取消约束。删除者先在一个写事务中领取：lease 为空或已过期、且没有 `sandbox` hold 与未过期的 `run` hold 时，写入自己的 token 与 lease。领取后：

- 有 `snapshot_id`：`deleteSnapshot`；`deleted` 或 `absent` 都以同一 token 改为 `deleted`。`in-use` 只放弃 lease，不算失败，留到下次。
- 没有 `snapshot_id`：`requested_at` 为空时直接结清。其余情况先 `findSnapshot(snapshot_name)`。`Ready` 或 `Failed` 时按 ID 删除，收到确认或 404 后结账。`Pending` 时放弃 lease，留到下次。`Absent` 只有在 `now ≥ requested_at + snapshotSettleMs` 之后才改为 `deleted`：在此之前查不到，不能排除对象稍后才出现，只放弃 lease。

单行查询或删除失败时放弃该行 lease，继续处理其它可领取行，最后汇总失败并保留服务返回的安全错误分类。用户声明的 Base template 与 snapshot 永不由 NiceEval 删除。

取消、失败与正常结束后，本 Run 不留下活跃的 staging 或 consumer 实例，也不留下自己持有且未过期的 `preparing` lease 或 `run` hold。回收失败保留登记并呈现错误，不改成静默成功。

## Provider driver

各 Provider 的 driver 原语（`preserves`、Base 身份、execution domain 与 snapshot 调用）见各自的架构页：

- [Docker](providers/docker.md#before-cache-snapshot-driver)
- [E2B](providers/e2b.md#远端-snapshot-driver)
- [OpenSandbox](providers/opensandbox.md#远端-snapshot-driver)
- [Instabox](providers/instabox.md#远端-snapshot-driver)

## 验收

用户路径由 [云 Sandbox 的一批 Attempt 只准备一次](../use-case/sandbox-cloud-before-cache.md) 从安装后的 CLI 验收，E2B 与 Instabox 各跑一次真实服务。下列情形无法靠普通运行稳定触发，在 driver 边界或账本边界由 [Sandbox 的性质](../README.md#性质)守护，以公开准备结果和最终资源状态作为证据：

- 连续推进：E2B 与 Instabox 冷启动 `Base → 1 → 2` 只创建一个 staging；OpenSandbox 创建两个。Instabox 用真实服务验收一次：本轮发布的多份 snapshot 来自同一个 `sourceMachineId`。
- 发布点：同一 `changeFrequency` 的线性链 `Base → 1 → 2 → 3`（无分叉、只有 3 是配对终端）只发布 3；之后只改 2 时从 Base 重新执行 1–3。
- staging 创建前父 snapshot 被删除或 artifact 标记损坏：节点 `degraded(parent-unavailable)`，不发布，目标配对从更浅的可用祖先或 Base 开始。
- snapshot 请求超时：节点 `degraded(snapshot-uncertain)`，配对照常完成；Run 结束时按名称查到并删除该 snapshot。
- author action 失败：节点与后代 `failed`，依赖它的配对在派发前失败，其它分支照常。
- 复用池：第二条 Attempt 在同一实例上执行 before，并看见第一条在 workdir 外写下的标记与仍在运行的服务。
- 两个 Invocation 同时冷启动同一 key：只发出一次 snapshot 请求，后者以 `hit` 消费。
- 两个 Eval 用同名 action 声明不同内容：各自发布、互不取代，下一次运行都命中；同一 Eval 改内容仍取代自己的旧 artifact。
- 同一 Invocation 的两个 Experiment 共享前缀、之后分叉：共享节点只准备一次；两个 Run 的配对都从共享 artifact `Restored`，不出现 `hold-missing`；E2B、Instabox 与 OpenSandbox 三个 driver 各验一次。
- busy 等待后对方发布：等待方持有自己的 `run` hold 并以 `hit` 消费。
- 每种消费回退各给出对应的具名原因。
- 旧持有者暂停超过 lease、接管者发布后旧持有者恢复：旧持有者不发布、不删除，节点 `degraded(lease-lost)`。
- 删除领取与消费互斥：有 `sandbox` hold 或未过期 `run` hold 时不调用删除。
- 新增不在 `preserves.disks` 内的可写挂载：`degraded(mounted-state)`；Instabox `/data` 中的 action 结果正常恢复。
- 换 domain：不命中，也不删除另一 domain 的 artifact。
- Agent 派生节点：第一次运行发布派生 snapshot，同批其它 Attempt 与下一次 Invocation 的 `agent.install` 探测命中、不上传 payload。
  改 before 链上任一 eligible action，只重建该节点、其后代与派生节点；链中有 opaque callback 时，派生节点仍接在它之前并命中。
- 取消：保留已发布的祖先，不留活跃 staging、自有 `preparing` lease 或 `run` hold。
