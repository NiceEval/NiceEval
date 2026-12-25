# SQLite 存储与资源生命周期

本页定义内部 SQLite adapter 的物理策略，不增加公共 Record writer 或 SQL API。
数据库归属见[持久化与 Repository 边界](../../../architecture.md#持久化与-repository-边界)。
Run 状态、Attempt publication、portable gate 与格式准入由 [Run 架构](README.md) 定义。

## 逻辑事实与物理行

ProjectDatabase 使用仓库拥有的 STRICT schema、固定 prepared statements 与 typed row decoder。
Core、附件、collection item、reference 与 Content chunk 都在同一数据库中。Run、Attempt 与判分的行各只有一份，见[数据模型](../../result-retention/data-model.md)。
family 不拥有 table；Host 按通用字段保存未知 family 的原始 bytes 与引用关系，不要求先解码其业务 Schema。

Content metadata 保存逻辑 identity、byte length、整体 digest 与 chunk count。
chunk rows 按 Content identity 与 ordinal 唯一排列，单行受内部结构上限保护。
输入 Stream 的 chunk 不决定持久 ordinal、row size 或事务边界；物理分块不改变逻辑 bytes、digest 或 family 事实。
作者不选择 path、table、index、pragma、transaction 或 chunk size。

固定 family 可发布专用定位 collection。Host 以受管暂存索引核对 owner、family 与定位键的唯一性。
publication 校验定位 collection 与事实逐项闭合。定位 collection 按规范键顺序写入既有 ordinal 主键，保留通用行身份公式。
使用与校验规则由 family 的契约定义，例如[执行轨迹的身份索引](observability-attachments.md#身份索引)。

Host 在接纳前验证并冻结 command identity、canonical bytes 与 digest。
mailbox 同时按 encoded bytes 和 command count 施加 backpressure，不通过丢弃 item 取得进展。
builder 与 Content source 在事务外消费一次；SQLite busy retry 只重新提交冻结 command，不重新执行作者代码。
已接纳 command 属于所属 Attempt 的 backlog，取消调用方等待不能撤回它。
长时间的流式采集同样按冻结批次进入 mailbox，每批是一个独立 command；流持续多久都不延长单个写事务。

同一 command identity 的重试只有在完整 identity 与 digest 一致时才能返回已提交结果。
commit 后、ack 前的进程终止不改变提交事实；无法确认的 commit 必须重读确认，不能猜成功。
identity 冲突或后台 storage failure 使所属 writer fail closed，不能静默少写后发布完整 closure。
未发布与已发布 facts 的可见性遵守 [Attempt publication](README.md#attempt-publication)，不由物理文件或 chunk 的存在决定。

## 写入进展与事务

持续写入由每个进程至多一个 dedicated storage worker 负责，避免同步 SQLite 长期阻塞运行主线程。
多个本机进程共享 WAL；任一时刻只持有一个短 write transaction。
网络、Provider、模型、Sandbox 与 producer 等待都在事务外，Content 按有界 row/byte batch 提交并释放锁。
WAL 只用于具备相应 shared-memory 与 locking 语义的本机 filesystem。

高并发批量执行时，多个 Attempt 并发封存产生的 command 汇总至 storage worker 内部 mailbox。
worker 采用带等待时延与批量上限的写入防抖策略，在事务内以紧凑批次提交 collection items 与 Content chunks，
避免高频微事务竞争 SQLite 文件锁。

SQLite file lock 不提供公平性。
worker 在尝试 write lock 前先进入 ProjectDatabase 内 Host-owned coordination tables 的 FIFO writer admission。
每个进程至多一个 waiter，每张 ticket 只执行一个有界 batch；提交后交还 ticket，有 backlog 时重新排队。
取消、deadline 或经证明的 owner 终止均释放或回收 admission；后续健康 waiter 继续前进。
owner 终止证明遵守 [Run recovery](lifecycle.md)，不能用 TTL 或 PID 猜测代替。

同一 operation deadline 约束 admission 与 SQLite busy wait；耗尽形成具名 contention failure，不形成业务 partial。
writer admission、portable barrier 与协调事实都属于内部 SQLite adapter，不通过 JSON sidecar、第二份数据库或通用锁 API 暴露。
portable gate 仍按 [Run 架构](README.md#portable-gate-与不可信输入) 拒绝活动工作，不把 admission 队列排空视为 gate 成功。

## 按需读取与验证

短生命周期 `show`/`compare` 直接打开 read-only connection，完成固定查询后关闭，不启动 storage worker。
持续 Inspection session 也不长期持有 read transaction；固定 cutoff 后只读所需的 immutable facts。
family 查询使用 owner/family index，只有消费 Content 时才按 ordinal 增量读取 chunk，并在交付后释放临时 buffer。
整体 bytes/text 读取在分配前执行 admission；拒绝整体读取不能把有效 Content 判为 corruption。

hostile reader 使用 exact schema allowlist、runtime limits、defensive mode 与 `trusted_schema=OFF`。
它关闭 extension loading，将 `ATTACH` limit 设为零，并以 authorizer 拒绝 DDL、写入及非 `main` database access。
SQLite integrity 不能代替 publication closure、Content length/digest 与引用的验证。
本机 operational 信任与外部输入的验证强度分别遵守 [Inspection 读取边界](../../inspection/architecture.md#读取信任与成本)。

50,000 items 与合计 144 MiB Content 的功能依据见[SQLite 采用收据](../../../research/record-storage/root-wide-sqlite-receipt.md)。
它证明增量处理、完整性与资源生命周期，不构成 heap、RSS、latency、throughput、database growth 或 Git growth SLO。

## 跨库汇合与子集导出

跨库汇合由 `run import` 驱动。它先以只读 defensive reader 验证外部单文件 Record 的 Schema、publication closure 与 Content digest。
源文件仍须是没有未合并写入的单文件，并在私有副本中验证。`run import` 不要求它处于 portable 状态，因为未收口的 Run 与协调状态都不导入。

写入前，从同一份私有副本一次算定跳过集合：先取来源为 `archive` 或尚未收口的 Run，再沿 binding 反复加入引用它们的 Run。
引用包括 Attempt 的 origin Run 与判分所属的 Run。因此导入的 Run 不会引用未导入的 Run。
目标库已有某个被跳过的 Run 时，引用它的 Run 仍然跳过，因为两侧的内容未必相同。原因与输出见 [CLI](../cli.md)。

随后在 ProjectDatabase 的短事务内增量写入其余 Run、Planned attempt、Attempt、判分、family facts 与对应 Content chunks。
若目标库已存在相同 Run ID 且各字段散列一致，判定为已存在；若内容不一致或该 ID 已删除，则完整回滚并报告具名错误。
这项比较只针对待导入的 Run。
提交后更新当前 ProjectDatabase 的发布时钟，使汇入事实对后续 Inspection 与缓存复用立即生效。
汇入的终态 Run 随后写出[归档](../../result-retention/architecture.md#写入时机)。

子集导出由 `run export` 驱动。它接收显式 Run ID 列表，提取目标 Run 及其传递依赖的全部 Attempt、判分、family facts 与 Content chunks。
导出直接写入独立的全新单文件 SQLite 数据库，并封口为自洽的 Record publication envelope。
导出文件不包含未选中的历史 Run、临时 coordination 状态与未引用的 chunk，确保离线交付独立可用。
