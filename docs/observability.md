# Observability —— 运行反馈、持久观测与 Inspection

Observability 有两条边界。运行中的反馈只服务当前进程；停稳后的观测写入 Record。Record durable
catalog 按 capture authority 固定 source family。固定 Inspection operation 从这些 source 关闭执行轨迹、conversation、usage、
commands、timing、diagnostics 与 source navigation；Delivery 只消费闭合 operation result。

本页是 Observability 领域的唯一入口。字段、限制、seal 和读取语义的精确 durable schema 由
[Observability Source receipts](feature/run/architecture/observability-attachments.md) 定义；本页说明它在
运行、读取与报告边界中的位置。

## 数据路径

```text
Adapter / SessionManager / Sandbox / Runner
        │
        ├─ 运行中反馈 → TTY、机器可读进程反馈
        │
        └─ 收集、脱敏、seal
                         │
                         ▼
     fixed Observability source family
                         │
                         ▼
       Record Host source read → fixed Inspection operation → query | View
```

终端进度、心跳、活动行与临时计数不进入 Record。进程退出后，只有已发布 Run 内的
RecordAttachment 只能由固定 query operation 或 View 读取。

## 固定 source family 与 capture authority

| family | owner | capture authority | durable fact |
|---|---|---|---|
| `niceeval.execution-traces` | Attempt | Adapter 封存快照 | 通用事件、主体、显式关系、范围与精确证据引用 |
| `niceeval.adapter-usage` | Attempt | Adapter 显式采集 | 已登记外部调用的最终用量快照 |
| `niceeval.agent-turns` | Attempt | Adapter | 解释并脱敏后的 terminal Turn 与 provider usage observation |
| `niceeval.turn-contexts` | Attempt | SessionManager | 每个物理 `t.send` 当时已知的 source context |
| `niceeval.sandbox-commands` | Attempt | Sandbox wrapper | command manifest、唯一终态与安全 stream |
| `niceeval.interaction-log` | Attempt | 作者的 `t` 与 `t.sandbox` 入口 | `test(t)` 每次交互的参数与完整结果，见[交互记录](feature/replayable-grading/architecture.md#interaction-log) |
| `niceeval.runner-activities` | Attempt、Run | 对应 owner 的 Runner monotonic clock | activity、phase、anchor 与区间 |
| `niceeval.runner-diagnostics` | Attempt、Run | 对应 owner 的 Runner diagnostic sink | advisory 与 execution error |
| `niceeval.identity-manifests` | Run | Runner 在 Run 创建时 | 每个 Eval 的 identity manifest 与 domain 版本，只用于解释身份差异，见 [Cache · 差异说明](feature/experiments/architecture/cache.md#差异说明) |

这些 source 与 `niceeval.assertions`、`niceeval.file-changes`、`niceeval.sources`、`niceeval.artifacts` 共同组成
Record 的 fixed catalog；各自 owner 由 catalog 声明。

`niceeval.sources` 由 Run 拥有，只追加亲历的源码快照。每次 Attempt 发布前，其引用的新增 source item 必须先持久化；
因此运行中读取和崩溃恢复都能得到完整来源。已有 item 不覆盖，Run seal 收录全部已追加 item。
这项采集顺序不参与 Eval 身份计算，不改变 identity manifests 或任何身份摘要。

一个 capture authority 只能保存自己亲历且有权解释的事实。reference Member 沿精确 origin Attempt 读取，
不复制 source payload。conversation、usage、commands、timing、diagnostics 与 source navigation 都是读侧投影，
不占 durable catalog entry。

## Collection、limitation 与 source read

collection 说明已经写入 payload 的采集完备度，只有 complete 与 partial：

- complete 的 limitations 必须为空；零条 observation 也可以 complete。
- partial 必须带至少一条封闭的结构化 limitation，说明脱敏、输入不能归一、采集失败或外部生产者放弃造成的缺口。
  条目数、文本长度与总字节不构成 limitation；超过行内阈值的值存为 Content 分块，逐条事实按 collection item 保存。

partial 表示已保存事实有明确缺口，不表示“没有发生”。reader 逐 source 保留以下状态：

| state | 含义 |
|---|---|
| `complete` | exact payload 与 owner-local blob closure 已验证，capture authority 完整观察了集合 |
| `partial` | 安全前缀已验证，且 limitations 明确列出缺口 |
| `not-recorded` | Seal manifest 没有该 owner 的 source，不等于 complete-empty |
| `invalid` | manifest、envelope、payload、segment identity、ref 或 closure 无效 |

形成 source value 前的 I/O 或 permission failure 是 typed read failure，不会伪装成空数据。旧
`niceeval.record` beta format 不进入 current reader 或 maintenance，明确返回 `unsupported-format`。它缺少
可证明的 capture authority 与 provenance，不能拆分或伪迁移成 source receipt。

source envelope 都是 exact JSON。未知 envelope 字段、重复 identity 和不符合 schema 的值都会使对应 Attachment 为 invalid；规模不是 invalid 的理由。
`niceeval.execution-traces` 的领域 payload 与 scope boundary 是显式允许的有限 plain JSON，领域 schema 由 Adapter 验证。
其它 source 不接受 metadata、attributes、data 或任意 JSON 扩展袋。

## 通用执行轨迹

执行事件保留其领域类型，conversation、turn 与 tool 是内建 producer 的特例。Adapter 通过
[`recordTrace`](feature/adapters/library/README.md#保存通用执行轨迹) 提交不可变快照，事件进入原生 collection。
快照头保存 schema identity、完整度和 scope 声明；事件保存主体、source 顺序、clock、显式关系与精确证据引用。

导入 key、框架 eventId 和可缺失的原生 source eventId 分开。展示顺序不证明跨 source 因果，接纳或取消也不证明操作完成。
测量边界与 scope membership 是 Adapter 声明，不生成 score、Verdict 或有效样本分母。
会话 source 保留原 revision 和 item/tool identity，由内建投影参与同一通用读取，不重复写入或汇总 usage。

Inspection 提供有界摘要、分页和精确事件/证据读取。精确 selector 不依赖默认 outline 是否展示该 ID。
CLI 与 Web 使用同一关闭结果，领域作者不能提供执行代码或 formatter。
人读形式由 Adapter 在写入时以封闭词汇的[事件展示块](feature/adapters/library/README.md#事件展示块)交付，随事件封存；
读取不加载项目或 Adapter，同一 NiceEval 版本对同一 Record 给出相同展示。payload 与附件均须是可公开且已脱敏的证据，
不能借开放字段保存 hidden chain of thought、secret 或未解释的私有 provider 帧。

## 用户可见对话与临时输入

conversation 从 `agent-turns` 与 `turn-contexts` 投影 provider-neutral 的用户可见语义：

- user 与 assistant message，以及 tool call 与 tool result；
- 已经提供给用户的 thinking summary；
- subagent、input request、skill load、context injection、compaction 与 conversation error。

tool call 保留 source-native name；hidden chain of thought 不落盘。

Adapter 可以在内存中读取 SDK、CLI 或协议帧，但不得把 raw provider frame、原始请求体、原始响应体或
provider 私有 trace 属性写入 Record。不能映射到固定 variant 的输入只增加 Agent Turns source limitation。

Adapter 可以解释自己的 tape、JSONL、SDK stream 或临时标准事件流，但只向 NiceEval 交付已解释、脱敏的
terminal `Turn`。raw tape、raw frame、原始请求与响应、hidden chain of thought、secret 和任意 attribute
都不能进入 Record。

### Canonical 目标: OpenTelemetry GenAI 语义约定，不发明私有 schema

OTel GenAI 语义可帮助 Runner 在内存中识别操作与时间。它只是 Runner Activities 的 capture input；
Record 不保存 raw OTLP、span attribute 或 provider 名称。

OTel bridge 只在事件发生时把 span 绑定到 exact Run 或 Attempt、同一枚 verified owner-monotonic clock、
稳定 phase / label 与 capture-time refs。它不在事后从 epoch 推回 owner offset。不能同时证明这些条件的
span 不形成 activity，并使 Runner Activities source 以 `unsupported-input` 保持 partial。

### 链路主干统一，细节属性开放

LLM App 的调用轨迹使用分层 Span 树表示。
拓扑结构与核心角色统一为四类：`llm`（单次模型调用）、`retriever`（检索与召回）、`tool`（工具或函数执行）、`chain`（复合管道容器）。
四类核心角色固定常用事实（模型名、Token 消耗、检索片段、输入输出），支撑通用瀑布图与聚合呈现。
各步骤专有的业务参数在 `attributes` 键值对中自由挂载；非标准步骤允许使用自定义角色。
执行上下文通过单参 Contextual Match（如 `contextRecall`、`faithfulness`）或 `t.trace` 作用域方法直接读取链路事实并登记断言，不需要作者在测试外手动提取变量保存状态。

### 每个 Agent 一个薄 mapper

每个 Adapter 把自己的协议输入映射成 terminal Turn。mapper 不能让 Inspection 依赖 provider 分支，也不能以
未知字段透传绕过 `niceeval.agent-turns` 的固定输入。

## 命令、安全输出与诊断

每次 Sandbox command 先收集脱敏 manifest，再收集一个终态 result。成功、非零退出、取消与未启动都
保留 observed result；没有终态时以 partial limitation 表示缺口，不能只留下 manifest。

stdout 与 stderr 分流处理。collector 先把输入转成安全 UTF-8，再应用已知敏感值脱敏，然后完整保存每一流。
不超过 4,096 bytes 的流 inline，更长的流按 Content 分块写入 `niceeval.sandbox-commands` 自己的 blob closure；
4,096 bytes 只是行内阈值。命令条数、argv 长度与路径长度同样不设领域上限。替换非 UTF-8 或脱敏会留下 partial limitation。
人读输出与 Inspection 预览只显示有界尾部，并给出读取完整输出的命令入口。

这种脱敏只处理 collector 已知的敏感值。它不是未知 secret 的检测器，也不是恶意 JavaScript、恶意
provider 或 hostile filesystem 的安全沙箱。

`niceeval.runner-diagnostics` 分开保存 advisory 与 execution error。它只允许公开 code、受限安全摘要、
稳定 phase、安全 cause chain 与可选 SourceItem frame；不保存 raw Error.message、stack、Cause、绝对路径、
secret 或任意 JSON。诊断是观测事实，不自动改变 assertion outcome 或 reuse decision。

## 用量、成本与时间

普通 Adapter 通过 `recordUsage()` 上报每次物理外部调用及可选 reported cost，保存于 `niceeval.adapter-usage`。
它不生成 Turn，也不证明全部外部调用都已上报；没有登记事实时保持 `not-recorded`。

`niceeval.agent-turns` 保存原子 usage observation，而非 Attempt 总计。token bucket、一个 request 与一笔
provider observed cost 各自是一项 observation。provider cost 只承载上游如实带回的事实，不承载任何估算；
amount 使用 canonical decimal，并同时保存 provider 与 currency。

Inspection 从已封存的请求或 token 观测判断是否已经观测到应用用量。没有物理调用账本时，仍缺完整金额证据。
已有 provider 金额进入已知小计。无请求或 token 观测时保留缺用量提示，合法完整空账本证明无应用收费调用。

总 token、cache ratio、Runner `estimatedCostUSD`、FX、按币种小计、command success、owner-local observed timing window 与
diagnostic 分组都是 Calculation。

Runner 的预算 estimate 只供 `maxCost` 使用。Inspection 不读取该结果；它从 sealed Adapter Usage 选择每个物理调用的 effective cost。
reported cost 包括零并始终优先。只有 reported 缺席时，显式 configured fixed pricing profile 才能形成与同一 call 绑定的 estimate proof。
Judge 的输入 token 分桶缺失时，可在读取侧用封存费率与已知总量计算[费用区间](feature/judge/architecture.md#计价)。

所有 Calculation 显式声明所需 source 与完整度策略，不能回写 Record。`niceeval.runner-activities` 的
unknown outcome、partial source 或不完整 parent containment 不能单独证明 Attempt 总耗时或 critical path。

每份 Runner Activities source 有自己的 owner-monotonic clock。Run offset 与 Attempt offset 不能相减或拼接。
activity 保存稳定 phase、稳定 label、startOffsetMs、durationMs、可选 parent 与终态。decoder 验证
`startOffsetMs + durationMs` 是 non-negative safe integer。raw epoch、OTLP span、span attribute 与
provider 名称都不落盘。

### 阶段耗时

`attempt.timing` 读取对应 Attempt 已封存的 Runner activities，并按身份与 parent 还原阶段树。已观察到的开始偏移、持续时间、终态和可用的 Turn 或 telemetry 关联留在各自 source 中。不能识别的条目保留 limitation；读取不能按零补齐缺失阶段。

主链按观察时序包含 Sandbox 排队与创建、准备、Agent ensure/setup、workspace baseline、Eval send/Judge、diff 与判定。Sandbox 排队与创建使用不同阶段，比较 Provider 创建时间时可以单独观察后者。Sibling 区间可以重叠，用开始偏移读取并行关系，不能把子阶段时长直接相加。

主链耗时截至 Verdict。Agent teardown、Sandbox cleanup/stop 和 telemetry close 在后续单独计时，收尾失败由诊断及阶段终态表示。超时或取消时在中断点封口正在执行的阶段；无法可靠封口时，读取保留 partial 或 invalid。

没有请求 timing 的 operation 不加载这项投影。损坏事实只影响依赖该 source 的读取。固定 operation 能通过关联身份组合 timing 与 telemetry，但封存后的 source 各自保有其事实与读状态。

### 用量与成本：token / 计费

reported cost 是上游当时报告的单一有效金额。其它回执金额可以保存在 Adapter 原始附件中，但不进入通用成本聚合。
价格表、模型价、货币换算与总成本属于独立 Calculation 的输入和输出。estimate 保存自己的 fixed profile provenance、有效 rate、摘要和逐桶计算，不能冒充 reported observation。

每个物理调用至多贡献一个金额。Inspection 按 origin Attempt 与 `callId` 去重，按货币分别合计，并把 provenance kind 折为
`reported | estimated | mixed`。provenance kind 与完整度正交；partial estimate 贡献已知小计，但不增加完整调用数。

### OTLP traces-统一瀑布图

OTLP 可以通过 in-process bridge 补充本次进程的时间采集。bridge 在 span start/end 时使用同一个 owner
clock 采样，而不是把 exporter 中的 epoch timestamp 当作 offset。持久瀑布图只从 normalized activity
形成。无法归属到 exact Run / Attempt、clock domain 不可证、phase / label 不稳定或 refs 不精确的
span 不得加入 activity tree；它使对应 Runner Activities source 为 partial。

## owner-local identity、seal 与失败

turn、item、call、command、usage observation、activity 与 diagnostic 都由对应 capture authority mint
不可推导的 identity。它们不是数组下标、消息文本、时间戳或目录名称的函数。

Attempt finalizer 与 Run teardown 停稳各自适用的 capture authority。Attempt finalizer 逐个验证 Attempt-owned
source 的 collection、segment identity、limit、command/result pair、stream closure、activity tree 与 Sources
frame。验证后的 payload、source receipt 与 own blobs 一起进入同一 `AttemptPublicationEnvelope`；envelope 提交是
这些 Attempt facts 的 publication 门。

Run teardown 只处理 Run-owned source、终态与 absence reasons。它不重新 seal、发布或撤销
已提交的 Attempt envelope，也不能成为 Attempt 可见性的前置条件。

capture authority 完整观察到空集合时写 complete-empty source；这不等于另一 source 也完整，更不等于 duration
为零。采集不能完整时，authority 尽量 seal 已验证的安全前缀并写 partial limitation。不能安全构成 exact
payload、局部验证失败或 Record I/O failure 不会伪装成 complete 或空值。

## Inspection 与版本

Inspection operation 逐 source 消费 `complete` 或 `partial` payload，并在需要 command stream 文本时通过受限 capability
读取 inline 或 blob storage。它可以组合多个已声明 source 形成闭合结果，却不修改 Record、选择新的 owner
或把缺失数据解释为“没有发生”。`show` 与 View 只消费该结果，没有私有 reader 或额外数据权限。

五个 source family 各自拥有稳定 family identity 与 numeric persistence `revision`。current reader 只接受当前
source-first format；旧 aggregate 不会交给 Inspection 或相邻 Attachment migration。

## 宿主侧行为断言：t.observability

行为断言只消费自己声明的 evidence。缺少或 partial 的观测由该断言的完整度规则处理，不能解释为
“没有发生”。它不拥有原始 Attachment，也不改变 Inspection selection 的 denominator。

## 固定交付：`niceeval show` 与 `niceeval view`

`show` 与 View 只消费已关闭的 operation result。它们不重新打开 Record、不重跑 Adapter mapper，也不访问 provider、网络或当前 worktree。

## 相关阅读

- [Observability Source receipts](feature/run/architecture/observability-attachments.md)
  —— 五个 source family 的精确 payload、限制、seal 和 failure 语义。
- [Record 架构](feature/run/architecture/README.md) —— Core、closure、完成标识与 migration。
- [Record Library](feature/run/library.md) —— fixed family read、capture contract 与 Effect API。
- [Run → Inspection → Insight](feature/inspection/architecture.md#run-inspection-insight) —— 各层职责、依赖与交付边界。
- [Assertions 证据](feature/assertions/architecture/evidence.md) —— evidence 完整度怎样影响断言。
