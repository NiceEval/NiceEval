# Experiments 架构

Experiment 是可签入的运行配置。它选择 Eval、声明 Agent 和调度条件；[Run](../../run/README.md) 保存 expected Planned attempts、Planned attempt bindings 与已发布 Attempt。

## 实体关系

```text
Invocation
  ├─ Session（ProjectDatabase）：active / recovering / terminal Invocation projection
  └─ Run（Core）：一个已求值的 Experiment
      ├─ expected plannedAttempt（Core）
      │   └─ Member：plannedAttempt → exact Attempt
      │       ├─ relation：origin | reference（由关系推导）
      │       ├─ action：executed / carried / accepted
      │       └─ Attempt（Core outcome）
      ├─ missing plannedAttempt：active 时 pending，终态时为闭集 absence reason
      ├─ Attempt 固定事实：Assertions、五类 source receipt、File Changes、Artifacts
      └─ Run 固定事实：Observability、Sources、Artifacts
```

Runner 在调用开始时取得 `invocationId`，并为每个选中的 Experiment 形成 `ExecutionTarget`。一次 start transaction
共同冻结 active Session、`runId`、`startedAt`、`invocationId`、完整 expected Planned attempts 与 Run writer generation，提交后 Session 和 Run
立即可发现。reuse planning 在一个 `PublicationCutoff` 下只考察已发布 Attempt；不要求 origin Run 已经收口。

Invocation receipt 以 `createdRunIds` 关联本次已提交创建的 Run。终态 Session 是 receipt 的 durable portable Invocation projection；
它保留 completion 与 cutoff，供 `exp status --all` / `exp status <invocation-id>` 读取，而不是重建 live 面板。Run/Member/Attempt 的身份、分母、
action、reference 与 outcome 由 Run Core 唯一保存。

Assertions、五类 Observability source receipt、File Changes、Sources 与 Artifacts 按九项 Record catalog 的 owner 各自保存固定事实。source navigation 仅由 Turn Contexts、Runner Activities 与 Sources 在读侧形成。`points` 只在 Assertion 的 score facts 中出现，Inspection 只能从这些既有事实投影，不能另存 evaluation 或 verdict family。

Run 的 expected membership 是本次分母。每个 Planned attempt 最多有一个 Member；任何 Member 都无条件表示该 Planned attempt 由一个精确 Attempt 完整占据。Member 不保存会持续扩张的业务 kind。

Attempt 的 `origin.runId` 永远指向实际执行它的 Run。当当前 Member 的 `(runId, plannedAttemptId)` 与 Attempt.origin 完全相等时，relation 派生为 `origin`；否则为 `reference`。reference 只保存同一 Record 内的稳定 `{ originRunId, attemptId }`，不复制 Verdict、Usage、events 或 artifact。

源 Attempt 在自身 publication transaction 提交后 immutable，不等 origin Run 收口。后续读取
reference 时沿精确 publication identity 取得同一份事实。自动沿用与显式采用分别由
`carried` / `accepted` action 表达；published 只说明 Attempt 可读，资格仍由当次 policy 重新验证。
相同目标的后续 carry 可以使用经过重验的 accepted Member 作为采用见证，规则由[缓存契约](cache.md#采用后持续沿用)唯一拥有。
Core 不新增资格字段；源 Attempt 的 identity、评分与证据始终不变。

## 当前结果与运行计划

Experiment Host 在当前声明和固定 cutoff 上形成一次适用性判断，逐逻辑位置交付 `reuse` 或 `gap`。
`project.get` 与本机 Show/View 消费同一冻结输入，Inspection 负责关闭当前指标；固定历史 operation 不求值源码。
运行计划再应用 `--rerun`、保留现场等选项，scheduler 接收执行位置。执行选项不能改写当前结果可用性。

当前判断、`--dry` 与采用预览不创建 Run 或启动生命周期。正式运行先固定 source cutoff，再创建目标 Run；
实际 Run create 后，其中计划执行 Agent 的 pending 位置成为新的 source barrier；只计划重判的位置在得到结果前不遮蔽更早的执行。每个 ordinal 独立选择，局部采用不遮蔽兄弟位置。
完整规则与 `project-target/v2` 的输入形状见[缓存契约](cache.md)。

## 配置求值

配置优先级是 CLI flag → Experiment 字段 → Eval 字段 → `niceeval.config.ts` → 默认值。凭据变量与宿主条件不参加这条链。

| 字段 | 求值链 | 默认 |
|---|---|---|
| `timeoutMs` | `--timeout` → Experiment → Eval → config | 无上限 |
| `judge` | Experiment → Eval `judge` → config `judgeProvider` → 内置默认 | 需要 Judge 时报告缺少配置 |

`judge` 按字段合并，`undefined` 继续继承。Experiment 与 Eval 只能配置 Judge 的执行条件；rubric、
评分材料、Severity 与 threshold 仍由登记后的 Assertion 定义。

`apiKeyEnv` 只声明凭据位置，不进入可比性身份，也不写入 Record。所有消费者使用同一份已求值配置；调度、fingerprint、Core execution identity 与反馈不能各算一份。每个 `Eval × Experiment` 的有效 Judge 配置进入 execution identity；Run 的原始配置 identity 不被某个 Eval 改写。

Eval sourceClosure、登记数据、可达 dependency、NiceEval runtime revision 与有效配置共同决定自动失效。
外部根的 owner 与模块投影由 [Eval 装载](../../eval/architecture.md#外部-eval-发现与装载) 拥有；逐 Eval 身份与动态输入规则见 [身份与携带](cache.md#外部-eval-的身份与携带)。
Judge 的运行时 version/config 摘要只解释已经发生的评价，不能证明尚未执行的定义没有变化。
未捕获的宿主条件改变时，必须对选中范围使用 `--rerun all`；无法完整捕获的动态依赖不能自动携带。

## Coordination（协调）与 Run 级共享准备

Coordination 拥有 execution deduplication（执行去重）、同一 Experiment 的 dispatch claim（派发占用）、
本 Invocation 的 `maxConcurrency`，以及 build / lease（构建 / 租约）。其 case-lock、Session、after obligation 与 recovery
都是 `.niceeval/record-4.sqlite` 的 rows，不能从目录推断，也不另建 sidecar 或逐文件锁。长期 authority 不持有长 SQLite transaction；
观察、续约、fence 与 release 都以短事务重验 identity/generation。

Run Core 拥有预期位置、已发布 Attempt 与 Run 收口事实。多个 Invocation 可并发创建不同
Run；每次 Planned attempt binding 是独立原子发布点。

Eval 需要按需构建 Sandbox 时，BuildKey 构建、共享拉取与发布属于 Run 级活动，不属于任一 Attempt。

- 共享准备有独立并发、逐 key timeout、总准备上限与 Invocation abort。
- Attempt deadline 从取得构建输出并开始创建 Sandbox 时计算。
- 共享准备的时长和失败进入 Run diagnostics 与 timing。

完整规则由 [Sandbox · Run 级构建协调](../../sandbox/architecture/case.md#run-级构建协调共享准备的预算与调度) 定义。

## Experiment 生命周期

`before(ctx)` 与 `after(ctx)` 在宿主机执行，每个 Run 最多各一次。它们负责该 Experiment 的共享资源；Sandbox 内准备仍归 Eval 或 Experiment layer。

固定顺序如下：

1. Runner 确认至少有一个 Attempt 需要执行。
2. 执行 Experiment `before`。
3. 建立 Sandbox、准备任务输入并执行 Attempt。
4. 所有 Attempt 和 Sandbox 收尾后执行 Experiment `after`。

只要 `before` 的调用时点已经到达，`after` 就必须尝试一次。`before` 抛错时不派发 Attempt，但仍执行 `after`。

Hook 通过 `ExperimentHookContext` 上报 Run 范围的 progress 与 diagnostic，并以闭包管理运行时资源。它没有通用 durable writer；运行时观测只有经 NiceEval 已发布的 typed collector 或 Adapter 能力进入 Record catalog 中具名且 owner 固定的 family。它不能创建 Attempt Verdict，也不能把错误 diagnostic 当成失败判定。

## 强杀后的收尾

Runner 在触发 `before` 前，把 after 所需的稳定输入写入 ProjectDatabase 的 teardown-obligation row；它属于 Invocation Session，不建立 `.niceeval/teardowns/` 目录。

正常退出时，Runner 执行 after 并以短事务完成对应 obligation。下一次启动先按旧 obligation 的持久归属决定恢复入口，不根据当前声明推断。
通过集合的唯一 `after_registration_id` 关联到 State 集合时，启动自愈和普通 `exp recover` 都不能仅凭原宿主死亡执行或删除旧义务。
active/recovering 集合必须走显式集合恢复：验证 exact token、原 owner 终止与远端静默，再依次执行 Run 对账、exact after 和整组释放。

这也适用于纯 State，以及当前配置已删除或改变 State/sharedState 的情况；等待不占用新集合或执行资源。
非集合义务继续沿用原规则：确认原宿主结束后补 after；旧义务关联 sharedState key 时，还须取得该 key 的 exact authority。active/recovering 只等待，不自动接管。

这项启动义务独立于 `ExperimentLifecycleCell`：即使本次所有结果都 carry、没有任何 Attempt，selected Experiment 也必须等到旧登记已在同 key authority 下完成，或等操作员显式恢复；它不会借零 Attempt 跳过安全边界。

`niceeval exp recover <experiment>` 只运行这条补偿路径。它不建立 Run、Member 或 Attempt。

## 并发 Invocation

多个 Invocation 可并发创建 Run 并发布不同 Planned attempt。`show`、`view` 与 `exp --dry` 固定一个
`PublicationCutoff`：Run create、Planned attempt binding 和 Run close 按 commit revision 可见，不会拼出从未存在的状态。
物理 migration、snapshot 与回收只是内部实现，不形成用户 maintenance 命令。

`sharedState.key` 保护跨 Invocation 的外部可变状态。其持有期从 Experiment before 和 Sandbox before 之前开始。
最后一个 Attempt settle 后，同一 Experiment 的 reusable pool registry 先冻结，不能再创建 pool。

等待 sharedState 的协调 fiber 不占有有限的 dispatch execution worker 或 Provider lane；Experiment gate、global 并发名额和 Provider lane 仍约束实际 Sandbox / Agent body 的物理并发。因此同 key waiter 不会饿死当前 holder 的后继 Attempt。

全部 pool 的 single-flight stop 完成 Sandbox after 与 Provider finalizer，之后才执行 Experiment after。只有所有实际
cleanup 成功才释放 sharedState lease。before 失败仍要等待停稳并执行后续 cleanup；不会仅因 before 失败留下 lease。

若任何实际 cleanup、finalizer 或 after 失败、超时或中断，Runner 继续尝试余下收尾。lease 留给公开显式恢复，退出
sweep 不得删除。

sharedState authority 是 owner-token-checked 的不可变 generation transition：active、recovering 与 free 都只能从
精确前代发布下一代，旧 owner 无法删除或替换新 owner。

正常 contention 只发不含 token 的 `state-lease-waiting` info，且不写入 Run diagnostic。cleanup-required warning 只持久化 key 与原因；owner token 只在显式 public inspection 的人读输出中显示。

公开 explicit recovery 把输入 `sharedState.key` 当作恢复 authority。CLI 先从该 key 的 immutable generation 读取 owner evidence。

作者后来改名或删除当前 `sharedState` 声明时，旧 key 仍保留公开 inspection 与恢复入口。

随后 CLI 要求 selector 唯一，且它的 Experiment id 必须等于 immutable evidence 的 id。作者 sharedState target 的 `after` 必须是函数；纯 State 集合按 [集合恢复](../data-model.md#显式恢复) 判断已登记义务。
selector 不唯一、Experiment 不匹配或 after 缺失/非函数时，CLI 不进入 recovery transition，当前 active generation 保持原样。

recovery claim 后只核对由 immutable `{ experimentId, host, pid, processIdentity }` 绑定的那一条旧 after 登记。它绝不按
当前声明扫描或删除同 Experiment 的其它登记。

local recovery 对 PID 复用、缺失和 Linux `Z`/`X`/`x` 终态采用与 lease 相同的 identity 判定。identity 或预期登记的读取、格式
检查失败都 fail closed。

after 成功后，CLI 必须先原子删除这条精确登记，再发布 free generation。删除、重核或发布失败都 fail closed，recovering
generation 保持可 inspection、可重试；waiter 只能在旧 after 义务已经消失后进入。

若精确 token 已处于 free，CLI 不重跑 after，但仍仅能幂等清除可证明属于该 immutable owner 的遗留登记。不能证明或不能
清除时非零退出。

heartbeat 是按 exact owner token + process identity + generation 写入的 ProjectDatabase observation row。公开读取只在这些值仍匹配当前
immutable head 时采用它的时间显示。写/读失败不改变 authority，旧 owner 的观察值也不能影响新 generation。heartbeat 不会过期、
接管或复活持有者；PID/heartbeat 也从不是自动接管依据。

链只接受 `free → active`、`active/recovering → recovering` 与 `active/recovering → free`。连续 recovery 必须保留原始
owner evidence，并更换 recovery id 与 actor。free 的 `previous` 必须与真实前代完整相等；其它相邻状态一律 fail closed。

旧 locks 或 sessions rows 非空时，任何 writer mutation 都 fail closed：不迁移、不自动删除、也不尝试按旧格式接管。

`sharedState.key` 只协调外部可变状态，不提供 Record revision 或写事务。whole-root copy、Git checkout 或外部修改前必须停止相关 Invocation 和 reader；已经释放 reader 的 fixed Inspection operation 不访问该 root。

## Reuse planning 与 carry

具名 reuse planning（`project-target/v2`）接收当前目标、固定 cutoff 的已发布事实与本次 policy。它按
[Reuse planning](cache.md#project-targetv2-的-source-barrier) 选择 source barrier，先判定每个位置的适用性，
再形成 `reuse | regrade | execute` 动作。只读计划不分配 Invocation、Run 或 Planned attempt ID。

invocation coordinator 持有完整的 `ExecutionReusePlan`。Host 先完成 [regrade](../../replayable-grading/architecture.md#调度)。
planner/scheduler 只接收 execute 子序列，不能访问 Record 或重做资格判断。writer 最后接收 target、reuse intents 和 executed outcomes：reuse 与实际执行位置
都写相同的 Member 形状；前者成为 reference，后者连同新 Attempt 成为 origin。

reference Member 的永久 Core 保存：

- 当前 Run 与 Planned attempt identity；
- 被采用的 `{ originRunId, attemptId, gradingId }`；
- `carried`、`accepted` 或 `regraded` action。

没有已发布 Attempt 的 Planned attempt 不创建 Member。active Run 中它是 pending。Run close 时只能从以下闭集选择
absence reason：`early-exit-satisfied | budget-exhausted | stopped-by-failure |
interrupted-before-publication | dispatch-failed | execution-not-requested`。close 与全部 absence 在同一事务中提交。

新的 reuse planning 必须从 Core combined execution identity、Attempt outcome，以及固定 Assertions 和 Observability 重新校验，不能只信历史 action。
跨 identity 还必须重验对应的有限规则与采用见证；它只为相同目标提供沿用依据，不改变 origin 的事实。

## Invocation receipt 与退出

Runner 始终返回 Invocation receipt。它只包含：

```ts
interface InvocationReceipt {
  readonly invocationId: string;
  readonly createdRunIds: readonly string[];
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly completion: "completed" | "interrupted" | "failed";
  readonly publicationCutoff: string;
}
```

receipt 不复制 locator、Verdict、Usage、cost 或 Attempt 计数。需要这些结果时，以
`createdRunIds` 构造固定 Inspection request。
`publicationCutoff` 是调用结束时 Record 的 opaque publication 位置，只说明这份 receipt 观察到哪里，不是 Inspection request 的输入。
后续 `show` 以 `createdRunIds` 选择 Run，读取执行 `show` 时的当前 generation；其间新发布的 reference 或删除会反映在结果中。

进程退出码由本次 Runner 已知的 Verdict、执行错误和 Invocation completion 计算。receipt 只描述调用完成情况，不成为另一份结果摘要。

`createdRunIds` 穷尽列出已成功提交 create transaction 的 Run，不以 Run close 成功为门。

收到 `SIGINT` 时，Runner 停止新派发，保留所有已发布 Attempt，并把未发布 Planned attempt 以
`interrupted-before-publication` 收口。若 close 失败，receipt 仍列出该 Run，Invocation completion 为
`failed`；SIGKILL 无 receipt，之后由 `run list --invocation` 找回。

## 相关阅读

- [README](../README.md) —— `defineExperiment` 的公开配置。
- [Library](../library/README.md) —— 配置透传、Hook 与反馈入口。
- [缓存与携带](cache.md) —— fingerprint、carry 与 accept 资格。
- [实验改名](../cli/rename.md) —— 以 Core reference Member + `accepted` action 表达 Experiment 身份变化。
- [CLI](../cli/README.md) —— Invocation、accept、查询与机器输出。
- [Run](../../run/README.md) —— Run、Member、Attempt publication 与 lifecycle 的 owner。

## 租约集合

持有任何 sharedState key 的 Experiment 都使用 [持久租约集合](../data-model.md)，在全部 Run 原子创建后、Hook 与 Sandbox 前原子冻结全部成员。
只声明作者 `sharedState.key` 的 Experiment 得到只含这一个成员的集合；绑定 State 时再加入自动 State keys。没有不属于集合的 key 持有，也没有另一套单 key 生命周期。
每个 Experiment 独立通过此门禁，不等待其它集合；case-lock claim 在集合取得后按执行准入建立。
集合使用上述 immutable generation 链表达每个 key 的转移，取得、fencing、恢复和释放都只由集合事务完成。
