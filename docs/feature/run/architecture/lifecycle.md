# Run Lifecycle

本页拥有 Run Host、Runner、Inspection 与内部持久 adapter 之间的跨 owner 顺序。

## 创建与执行

```text
Invocation starts
  → one transaction creates active Session + Runs + expected plannedAttempts + Run writer generations
  → each Experiment independently acquires its required leases
  → claim case locks at execution admission
  → publish origin/reference plannedAttempt bindings independently
  → close Run: terminal state + absence reasons
  → write the Run archive
  → return InvocationReceipt at one PublicationCutoff
```

Run create 与 active Invocation Session 一旦共同提交就分别进入 `run list` 与 `exp status`。
Attempt 可以分批进入内部 staging；只有 publication transaction 提交后才公开。

staging aggregate 与已发布事实位于同一个 canonical `.niceeval/record-4.sqlite`。两者由状态、writer generation 与 publication
revision 隔离，不得建立 per-Run、per-Attempt、Session 或 lock SQLite/sidecar。
长期持有的 case-lock 或 Session authority 不持有长 SQLite transaction；每次观察或 mutation 都以短事务重验 exact identity 与 generation。
Run close 不重新发布或撤销 Attempt，只冻结终态与剩余 absence reasons。

正常退出停止新的 reservation，等待已经接纳的 Attempt publication，再提交 Run close。

SIGINT 与 SIGTERM 走同一受控路径：发布已经完成的 Attempt，并把没有 publication 的 Planned attempt 以 `interrupted-before-publication` 收口。

普通 Adapter 的在途 Attempt 先停止 forward，在固定 cleanup 总预算内排空尾部采集，再把可验证的 `errored` Attempt 发布到仍活动的 Run。
Runner 等待这次 publication 后恢复中断，停止后续派发，再提交 Run 终态。封口或存储失败仍按 Run 失败与 absence 规则处理，不伪造已发布结果。

它返回 `interrupted` receipt，并在同一收尾路径把 Session 收口为 durable Invocation projection。
随后关闭 writer、checkpoint 并 truncate WAL，再以内建只读路径重开 canonical database。
只有 schema、引用闭包、publication 和领域不变量验证全部通过，CLI 才成功交付 receipt 与 portable Record。

## 材料 receiver 与 Judge 封存

Attempt 创建时先建立 Assertion runtime、统计 owner 与 Judge collector，但 application receiver 尚未开放。
create 正常返回后，先重验 Attempt 仍开放，再创建 guarded app 与 receiver。
assertions factory 只装配同步方法，此时 app 访问与材料读取均被 guard 拒绝。
方法与返回对象全部校验通过后一次开放 app/receiver，再交付 Eval facade 开始 test；失败则关闭 receiver，不留下部分开放能力。

取消先关闭作者登记和全部 receiver，再中止受管模型，资源沿既有独立 cleanup 阶段释放。
create 在取消后迟到返回仍承担 Adapter cleanup 义务，但不组装 Eval facade、不安装 ctx，也不重开 reader。
Agent receiver 同样在自身 facade 就绪后开放，并在 Attempt 取消时统一关闭。
断言的采集结果按 [封口收据规则](../../assertions/architecture/evidence.md#封口收据) 保存。

Judge collector 在应用 create 前创建；新的已执行 Attempt 即使 create 失败也封存完整空账本。
未执行或跳过的计划 Attempt 不虚构 collector。root、Session 与 Turn 使用同一 Attempt owner，应用用量仍保持独立。

Attempt 终止先关闭所有 entry admission 与打开的传输 capability，再触发 abort。
在既有有界释放期限内收拢 transport 资源后冻结账本；同次 Assertions 预发布结果将 entryIndex 绑定为正式 entryId。
Assertions 与 Judge 附件属于同一份判分，与 Attempt 在同一 publication 中提交；费用完整性不依赖 QA 判定或审计正文是否可读。
传输的首次回执截止、entry 局部超时和释放上限由 [Judge 生命周期](../../judge/architecture.md#judge-传输生命周期) 拥有。

## 崩溃与 recovery

SIGKILL 可能在 ProjectDatabase 中留下 `active` Run 与未发布 aggregate，但不会产生半个公开 Attempt。普通读取继续展示
Run、已发布 Attempt 与 pending Planned attempts，不根据时间推断 owner 已死，也不在打开时删除或晋升运行中 rows。

`run recover` 必须取得精确 process identity 已终止的可验证证据。
writer 在取得 generation 时封存自己的 process identity；recover 在同一台机器上重新观察同样的字段。
Linux 与 Darwin 是提供这种证据的平台，两者使用同一判定规则，只是取证位置不同：

| 字段 | Linux | Darwin |
|---|---|---|
| 机器身份 | `/etc/machine-id` 的摘要 | IOPlatformUUID 的摘要 |
| 启动身份 | `/proc/sys/kernel/random/boot_id` | `kern.bootsessionuuid` |
| 主机名摘要 | `/etc/machine-id` 与主机名一起求摘要 | IOPlatformUUID 与主机名一起求摘要 |
| 进程隔离域 | `/proc/self/ns/pid` | 无，固定为整机 |
| 进程启动时刻 | `/proc/<pid>/stat` 的 starttime | 内核保存的进程启动时刻，精度至少到秒 |

主机名常带人名，也容易猜出，所以摘要包含机器身份的原值，而原值不写入 Record。机器身份相同才会比较主机名摘要。

判定按字段顺序进行：

- 机器身份或进程隔离域不同：`unproven`，不能在别的机器上判定 owner 生死。
- 启动身份不同：旧 owner 随上一次启动终止，判为 `terminated`。主机名摘要也不同时，另标为可能的克隆机。
- 同一次启动内，pid 对应进程的启动时刻与封存值相同：`active`，recover 以 `run-owner-active` 拒绝。
- 同一次启动内，pid 不存在或启动时刻不同：`terminated`。
- 任一字段取证失败，或运行在其它平台：`unproven`，recover 以 `run-owner-termination-unproven` 拒绝。

克隆的虚拟机可以有相同的机器身份。它与原机共用结果目录时，启动身份不同并不证明 owner 已终止。
因此没有用户要求的[自动恢复](../../result-retention/architecture.md#unfinished-origin)遇到可能的克隆机时不改变 Run，只给出警告；`run recover` 由用户确认，规则不变。

启动时刻只有秒级精度时，pid 在同一秒内被复用会被判为 `active`。这个误判只会拒绝恢复，不会接管仍在运行的 owner，因此可以接受。

它以两阶段、可重试的 `active → recovering → interrupted` 收口。
第一笔短事务 fence owner generation、写入精确 recovery actor，并清除仅属该 owner 的未发布 aggregate。
第二笔短事务重验 actor/generation、写 recovery receipt，并把 Run 与 pending-Planned attempt absence reasons 共同收口。

绑定 State 时，这笔事务先按 [State 事实终结](../../experiments/data-model.md#状态事实终结) 对账并终结全部 execution，再写同一 cutoff 的 Run 终态。
除[损坏的 Run](#删除损坏的-run)外，集合 recovery 必须调用这个 Run recovery actor；Run recovery 不释放 State 租约，也不执行 Experiment after。

exact Run recovery 只收口指定 Run，不替同一 Invocation 的其它 Run 收口。
恢复该 Invocation 最后一个非终态 Run 时，第二笔事务重新验证 Session 的精确 owner 已终止，再 fence 并终结 Session，保存全部 Run 引用的终态 projection。
Session 与这个 Run 的终态共同提交；取证不足或事务失败时共同回滚，保留可重试的 Run recovery。

原 Host 的 recovery 调用已经结束而 Run 仍为 recovering 时，原 Host 可以凭本进程私有的能力串行续办这次 recovery 的精确 generation。
续办事务重新验证当前 Run 与已提交 recovery actor 的 generation，沿用首次 fence 的证据与时间。
并发的续办、其它 Host 或其它进程都不能借此取得该 generation；原 Host 崩溃后，接替者仍须证明当前 actor 已终止。

恢复事务逐一核对该 Run 全部 expected Planned attempt 的 case lock，包括已经发布或携入的位置；只有精确 owner 已终止的锁才能释放。
仍存活或无法证明已终止的 owner 保持原锁，不因另一个 Run 的恢复被接管。
Session 终结不释放 State 租约；租约仍由既有的显式集合 recovery 完成 after 与整组释放。

恢复先 fence writer generation，再清除未发布数据，然后从行数据计算封口摘要。步骤见[中断恢复](../../result-retention/data-model.md#中断恢复)。
已发布 Attempt 的 closure 与 identity 保持不变；缺失 Planned attempt 只写 absence，不补造 Attempt。封口摘要与 Run、Session 终态在同一事务提交。

终态 Run 的 exact recover 可以终结遗留的活动 Session；没有残留时仍以 `run-terminal` 拒绝。
这种修复保持原 Run state、completedAt、publication cutoff、absence 与 Attempt，返回原有终态，不重新开放 Attempt publication。
所有 Run 都已终态时，才可在精确 owner 终止证明下终结 Session。

恢复保留已发布 Attempt 的完整传递引用闭包，以及已经持久化的 Run 附件。
缺失历史附件时拒绝恢复，诊断列出 Run、Attempt 与缺失 family；不能从当前 worktree 重建历史。
这项检查同时覆盖已发布内容与已完成的 Run 附件：它们引用的 family 必须存在，Content 必须完整。检查在第一笔事务写入前完成。
因此损坏的 Run 保持原状态，不会停在 `recovering`；每次恢复都返回 `run-damaged`，其它 Run 的恢复不受影响。用户可以[显式删除](#删除损坏的-run)它。

写命令在归档时按同一规则自动恢复被终态 Run 引用、且 owner 已证明终止的 Run，见[未收口的来源](../../result-retention/architecture.md#unfinished-origin)。
同一命令要求恢复这个 Run 时，直接返回它的终态。

任一步崩溃留下 `recovering`，只能由新的精确 recovery actor 重试，不能把它猜回 active 或 free。证据不足时 fail closed；没有 TTL、heartbeat expiry 或“看起来很久”接管。

旧 generation 无论迟到多久都不能发布 Attempt。所有终态也拒绝任何 generation 的新写入。recovery 是领域状态收口，
不会删除 Run 或 Attempt。

## 存储失败 {#storage-failure}

Run 已创建后，任何步骤的失败都写明原因、本次 Invocation 的全部 Run ID，以及还需要用户做什么；存储失败另外写明失败的操作。
这些内容只在 Invocation 的出口统一加上，与失败的种类和步骤无关：

- 有 Run 未收口时，只对这些 Run 给出 `niceeval run recover <run-id> --yes`；
- 全部 Run 已收口、但 Session 未终结时，给出其中一个 Run 的恢复命令，它会终结 Session；
- 全部已收口时说明结果已保存，不给出会被拒绝的恢复命令。

Host 先终结 Session，再判断需要恢复的 Run。命令以非零退出码结束，恢复命令在它退出后执行。
受控中断分别收口每个 Run，其中一个失败不影响其它 Run；失败的 Run 以 `run-unfinished` 诊断给出相同内容。
归档在收口之后写入，失败时只给出 [`archive-pending` 警告](../../result-retention/architecture.md#写入失败)。

## 删除与 retention

`run delete` 处理已收口的 Run，以及下文所述的损坏 Run。
若其租约集合仍为 active 或 recovering，以 `run-lease-recovery-required` 拒绝；先完成集合恢复，避免删除对账所需事实。它与 reference binding 串行化，事务内检查 incoming references 并发布 tombstone。
存在依赖时零删除；用户需要先显式删除依赖 Run。

目标是其 Invocation 最后一个未删除的 Run、而 Session 仍未终结时，以 `run-session-recovery-required` 拒绝，零删除。
exact Run recovery 是终结遗留 Session 的唯一入口，删掉最后一个 Run 会让 Session 再也无法收口。
owner 仍在运行时等它正常收口；owner 已终止时先对该 Run 执行 `run recover`，Session 终结后再删除。
这项检查与 incoming references 在同一删除事务内完成。

删除在 canonical `.niceeval/record-4.sqlite` 的一个事务中验证引用、移除该 Run 的 rows 并写入 tombstone，边界见[删除不变量](README.md#删除不变量)。
事务前 crash 不改变事实；事务提交后，新的 PublicationCutoff 不再读取该 Run。删除不产生另一份 SQLite。

### 删除损坏的 Run {#删除损坏的-run}

损坏的 Run 不能收口，它的 Session 也因此不能终结，项目库便无法进入 portable。所以用户可以显式删除它，不需要伪造终态。

删除事务依次完成以下步骤，任一步不成立即零删除：

1. 重新执行恢复前的附件核对。核对通过说明 Run 可以恢复，返回 `run-active`。
2. 按 recovery 的规则证明 writer 已终止。仍存活或无法证明时拒绝，正在进行的恢复同样受此保护。
3. 检查租约与 incoming references，规则与终态 Run 相同。
4. 按 recovery 的规则释放该 Run 的 case lock。
5. 写入 tombstone 并移除全部 rows，包括已发布与未发布的内容。
6. 同一 Invocation 不再有未收口的 Run 时，验证 Session owner 已终止，并把 Session 终结为 `interrupted`。

第 6 步取代 `run-session-recovery-required`，因为损坏的 Run 不能由恢复终结 Session。

损坏的 Run 仍持有租约时，集合 recovery 不调用 Run 收口，只在证明 writer 终止后对账并终结它的 State execution。
随后照常执行 after 并释放集合，Run 保持原状态，等待用户删除。

Record open 只接受当前格式标记与精确 schema。格式不符时明确拒绝，保留原件并提示 [`run upgrade`](../../result-retention/cli.md#niceeval-run-upgrade)。
未知格式、损坏数据或无法证明安全的旧 locks / sessions 均拒绝打开并保留原件，不尝试迁移或自动清空。
checkpoint、空间回收、generation lease 与 staging GC 都由内部 adapter 管理，不形成 maintenance 命令。
