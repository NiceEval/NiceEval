# 结果库的数据模型

结果库是项目当前格式唯一的 SQLite 文件 `.niceeval/record-4.sqlite`。Run、计划位置、Attempt 与判分的每项事实都只存一次。
格式标记为 `niceeval.record.4`，它同时启用交互记录、判分、归档与本页的表结构。其它标记一律拒绝打开。
文件名规则见[结果库文件](architecture.md#结果库文件)。

## 实体

```text
Run 1 ── N PlannedAttempt 1 ── 0..1 Binding ──► Attempt 1 ── N Grading
                          └─ 0..1 Absence           ▲              ▲
                                                    └── Binding 同时引用二者
```

| 表 | 每行保存 | 写入时机 |
| --- | --- | --- |
| `runs` | 身份、Invocation、Experiment、冻结的 Run Context、writer generation、终态、`created_revision`、`close_revision`、`seal_digest`、来源 `executed` 或 `archive` | 创建一次，收口时更新终态 |
| `planned_attempts` | Slot ID、次序、Eval ID、Attempt 序号、执行身份、判分身份、`runs_agent` | 随 Run 创建；之后只有 `runs_agent` 可以从 0 变为 1 |
| `attempts` | 身份、locator、origin Slot、generation、阶段、[outcome](../run/architecture/README.md#attempt-终态事实)、`closure_digest`、`published_revision` | 开始时建立，发布时冻结 |
| `gradings` | 判分 ID、Attempt、所属 Run、判分身份、来源、上一份判分 ID、[显式 skip 原因](../run/architecture/README.md#attempt-终态事实)及其裁剪标记、阶段、`closure_digest`、`published_revision` | 判分时建立，发布时冻结 |
| `bindings` | Slot、Attempt、判分、action、`binding_revision` | 发布或沿用时写一次 |
| `absences` | Slot、原因、`absence_revision` | Run 收口时写一次 |
| `attachments`、`attachment_references`、`collection_items`、`contents`、`content_chunks` | owner 为 Run、Attempt 或判分的 family 事实 | 随 owner 写入 |

`recoveries`、删除标记与发布时钟沿用[Run 架构](../run/architecture/README.md)的含义。
Invocation、锁、租约与 State 表的形状由各自的 owner 定义，指向 Run、Slot 或 Attempt 的外键改为引用本页的表。
Session 保存的 Run ID 不是外键，使 Run 可以删除；portable 校验要求该 ID 存在于 `runs` 或删除标记中。

判分以 `(attempt_id, grading_id)` 为主键。上一份判分 ID 只说明来历，不是外键，也不阻止删除。
`runs` 的 Invocation 对来源为 `archive` 的 Run 只是保存的 ID，不要求存在对应 Session。
writer generation 仅在来源为 `archive` 时可以为空，包括随它载入的 Attempt 与判分；这些行载入时已经是终态或已发布。

判分附件属于判分所在的 Run，它可以不同于 Attempt 的 origin Run。同一 Slot 可以有多个未发布的 Attempt，已发布的至多一个。

不存在 Slot、Member 或 publication closure 的第二份 JSON：

- 完整计划由 `planned_attempts` 读取。`runs_agent` 为 1 表示该位置计划执行 Agent，或已经准入过 Attempt；用途见 [source barrier](../experiments/architecture/cache.md#project-targetv2-的-source-barrier)；
- Member 由 `bindings` 与 `absences` 合并得到；
- Run Context 在创建时冻结，运行中的读取直接使用 `runs`；
- 未收口 Run 的结束时间为空，不用最近一次发布的时间代替。

`niceeval.assertions`、`niceeval.judge-usage` 与 `niceeval.attempt-note` 的 owner 是判分，其它 Attempt family 的 owner 是执行。

## 协调行

`record_metadata` 只保存格式标记、storage generation、创建时间、`barrier_state` 与 portable generation、revision。
Record 自身没有领域正文，因此不保存 Core payload 与摘要。

`barrier_state` 单独决定能否写入，取值为 `open`、`draining` 与 `portable`。只有 `open` 接受普通写入。
`draining` 期间，协调行保存 gate owner 的 ID、nonce、host、PID、boot ID 与进程启动标识，供崩溃后证明 owner 已终止。

gate 只由收尾的 Invocation 直接进入 `draining`。不存在先请求、后激活的第二种 barrier，也没有它的状态、请求时间、截止时间与租约。
writer admission 的 ticket、deadline 与租约不受影响。

## 写入量

记计划位置数为 P，本 Run 新执行的 Attempt 数为 A。创建 Run 写 P 行计划。
每次发布只写自己的 Attempt、判分、binding 与附件，不重写其它位置。收口写终态与缺失原因。

因此元数据写入总量与 P + A 成正比，单次发布的元数据写入量与 P 无关。

## 发布与 cutoff

Attempt 与它的首份判分在一个短事务中发布，取得同一个 revision：

1. 验证 barrier 为 `open`、Run 为 `active`、generation 匹配，目标 Slot 没有 binding 或 absence；
2. 验证附件完整、`closure_digest` 与事务外算出的结果一致，且判分身份等于该位置计划中的判分身份；
3. 把 Attempt 与判分从 `sealing` 改为 `published`；
4. 写入 binding，推进发布时钟。

重判只发布新的判分与 binding，两者取得同一个 revision。事务内同样核对判分身份，并验证所引用的 Attempt 已发布，且其 origin Run 没有删除。
放弃的重判不发布判分；已经发生的 Judge 用量写入本 Run 的附件 `niceeval.regrade-usage`。
沿用只写 binding，引用已发布的 Attempt 与判分。

一项事实在 `PublicationCutoff` 可见，当且仅当它自己的 revision 不大于 cutoff，且所属 Run 没有在 cutoff 前删除。
Run 收口、binding 与判分分别比较自己的 revision。晚于 cutoff 的收口仍显示为 `active`，晚于 cutoff 的 binding 仍显示为 `pending`。

## 未发布隔离

阶段只有 `staging`、`sealing` 与 `published`，且只能前进。公开读取只连接 `published` 行，不提供读取其它阶段的参数。
每次写入都在事务内核对 generation。已发布的 Attempt、判分及其附件，以及计划与 binding，由数据库触发器拒绝修改。
删除这些行时，同一事务必须已写入所属 Run 的删除标记；Run 是否收口都一样。

## 封口

Run 收口是一个事务：核对 generation，写入缺失原因，计算 `seal_digest`，再写入终态。Run 没有单独的封口中状态。
`seal_digest` 由已保存的 `closure_digest` 与附件摘要得出，不读取附件正文，因此可以在事务内计算。事务持有写锁，期间内容不会变化。

`closure_digest` 覆盖 owner 的核心字段与按 family 排序的附件摘要。附件摘要覆盖正文、引用和各 Content 的长度与摘要。
`seal_digest` 覆盖 Run Context、全部计划（含 `runs_agent`）、binding 引用的 closure、缺失原因和 Run 附件。

验证时按同一次序从行数据重算，并核对本 Run 发布的判分身份与计划一致。两种摘要都不含 revision、writer generation、阶段与 storage generation，因为导入和载入会重新分配它们。
Run 的来源、判分的来源与 skip 原因、binding 的 action 计入摘要。因此同一 Run 的归档载入版本与完整版本不同，导入时视为冲突。
库中不保存逐行的封口清单，也不为每个 chunk 增加清单行。

## 中断恢复

恢复沿用[现有 owner 取证规则](../run/architecture/lifecycle.md#崩溃与-recovery)：

1. 第一笔事务提升 generation，使旧 writer 的后续写入全部失败；
2. 同一事务删除该 Run 中没有发布的 Attempt、判分及其附件，包括为其它 Run 的 Attempt 建立的判分；
3. 第二笔事务为没有 binding 的 Slot 写入 `interrupted-before-publication`，计算封口并把 Run 改为 `interrupted`。

已发布的行在发布时已经完整，恢复不重建 Run、Slot 或 Member。任何一步中断后都可以从第一步重试。

## 引用与删除

判分属于发布它的 Run，并且自足：沿用旧 Judge 结果时，它复制该结果的事实与审计，不引用另一份判分的附件。删除 Run 时检查其 Attempt 与判分是否被其它 Run 的 binding 引用；存在引用则零删除并列出依赖。
因此重判后仍被新 Run 引用的原执行不能被单独删除。

删除在同一事务移除该 Run 的行并写入删除标记。标记只有 Run ID 与 revision。
边界见[删除不变量](../run/architecture/README.md#删除不变量)。

导入与导出按同一组表复制所选 Run、被引用的 Attempt 与判分。相同 ID 而摘要不同即为冲突，整次导入回滚。
