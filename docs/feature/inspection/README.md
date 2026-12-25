# Inspection

Inspection 通过固定 operation 读取并解释已发布 Run 与 Attempt 事实。当前项目 operation 还消费 Experiment Host
冻结的目标及适用性输入。每个 operation 把 selection、`PublicationCutoff` 与业务聚合关闭为可复现的结果。

```text
Run facts at PublicationCutoff → shared fixed Inspection operation
                              ├── Node adapter → niceeval show | niceeval compare
                              └── browser adapter → Insight View
```

## 资源检查与查看结果

`niceeval show <对象> [<方面>] [<ID>]` 是固定 Inspection operation 的统一读面，服务人读审阅与脚本自动化。
默认输出格式化终端视图，追加 `--json` 交付机器 document；每份输出都给出可粘贴的下一步命令，document 以 `links` 交付同一批命令。
比较两组 Run 使用 `niceeval compare`。
它们只格式化已关闭的 result，不建立第二个 selection、聚合或证据语义。语法见 [CLI](cli.md#读结果的命令)。

| 用户要查看什么 | 固定 operation 怎样承接 |
| --- | --- |
| 当前项目还缺哪些结果 | `project.get` 一次交付当前目标分母、covered、gap、旧结果入口及可用成员的质量指标；默认本机 Show 与 View 呈现同一结果。 |
| 历史 Results 与 Experiment × Eval 结果 | `overview.get` 一次交付历史各 cell 的成员、分母、Verdict tally、pass rate、score、USD cost、coverage 和可下钻 Attempt locator。 |
| 一个精确 Experiment 的概览 | `experiment.get` 在 Inspection 内按 exact `experimentId` 选择，交付该 Experiment 的 aggregate、Eval cells 与 Attempt locators。 |
| 一个 Run 的概览 | `run.get` 按 exact `runId` 一次关闭 state、时间、expected/published/missing、pending/absence、Planned attempt binding、Verdict、score、coverage、usage 与 limitations；`run.list` 承接分页发现。 |
| 一个精确 Attempt 的依据与调试事实 | `attempt.get` 交付身份、outcome、Verdict、score、Assertion 摘要、Evidence coverage、section 状态、诊断条目与提前停止的位置。`attempt.sources`、`attempt.trace`、`attempt.timing`、`attempt.usage` 和 `attempt.diff` 交付各固定切片。 |
| execution 中的一项已发布详情 | `attempt.trace.detail` 按 `itemId`、`toolOccurrenceId`、`commandId` 或通用轨迹的稳定 `eventId` / `evidenceId` 读取一项详情；原始 JSON Evidence 按已登记定位读取并有界续读。`attempt.assertion.detail` 按 `entryId` 交付一项 Assertion 调试依据。 |
| 收窄查看范围 | 每个 operation 的穷尽 request 只接受其声明的 Experiment、Run、Attempt 或 comparison selection。 |
| 两组 Run 的质量与成本 | `runs.compare` 返回两侧成员、Evidence，以及按题汇总的差值、区间与结论；可按允许的下降幅度给出判定。 |
| 一次读取会读什么、怎样解释 | 任一 `show` 命令加 `--explain`，给出 source、selection、comparison mode 与 fact kinds，不读取重 payload。 |

机器 document 始终保留 selection audit、denominator、limits、issues 与 Evidence。
Human renderer 只能在这些闭合值上排序、控制宽度和选择文字布局，不得重算业务判断。

## 固定 operation 边界

Inspection catalog 只接受具名 operation 与其穷尽 request/result。它涵盖 Results 所用的 `overview.get`，以及 Experiment 和 Run。
它也涵盖 Attempt、比较、Assertion detail、sources、execution outline/detail、timing、usage、diff、artifacts 和 diagnostics 等已发布事实。
调用方不能提交 SQL、JSON path、公式或临时统计。

Inspection 是已发布事实与 Delivery 之间的中间结果 owner。`run.get` 之类的闭合 result 在
pinned facts 与 exact `PublicationCutoff` 上形成。读取不写回 Run，也不写入持久派生表。

固定历史业务入口是 browser-neutral `selectInspectionOperation(facts, operation)`。
`project.get` 同时消费 Experiment Host 为当前 generation 形成的冻结输入，失败时不降级为历史结果。
Node CLI、Insight Host 与 [Inspection Host](library.md) 各自管理读取作用域，共用固定 operation。

它们不得各自建立 Node-only projection、浏览器 DTO 或第二套聚合。`facts.ts` 是所有 operation 共用的唯一
facts reader。每次读取先确定 selection 和 exact `PublicationCutoff`，再交付带 limits、issues 与 Evidence 的结果。
任何 consumer 都不能重选成员、补配结果，或从标量重新计算业务聚合。

人读浏览器体验、语言与 Preview 由 [Insight](../insight/README.md) 拥有。它在一个 View generation 的
`PublicationCutoff` 上调用同一固定 operation definition；当前 Results 还绑定 target identity。组件不写 SQL，也不从 raw rows 猜算事实。

- [Architecture](architecture.md)
- [CLI](cli.md)
- [Library](library.md)
- [Use cases](use-case/README.md)（含 [公开 Benchmark 站点发布路径](use-case/publish-benchmark-site.md)）

## 性质

### 默认快照与历史读取 {#latest-recorded-results}

观察 SDK、Show 和 View 的 Run 列表、Experiment 快照、总览和断言矩阵。每个 Experiment 的已记录结果默认只呈现最新计划中的位置和分数。
本机项目按当前声明显示缺口与可沿用成绩，缺口的历史成绩不随默认结果交付。
更早的 Run 只能经显式历史读取或精确身份访问。动作包括重跑、缩小题集、筛选、导出与切换历史读取。

### 精确读回与比较 {#exact-read-and-comparison}

观察机器文档、查询、终端 show 和比较结果。同一身份始终指向同一目标，比较保留各侧成员并写出未配对的题，缺失成本或 partial coverage 仍可见。动作包括切换 Run、Experiment、Eval 与 Attempt。

### 比较的证据强度 {#comparison-evidence}

观察比较结果的文本、机器文档与退出码。两侧相同时，按题结论误报差异的比例不超过区间的标称水平。
样本再少或差值全为零，区间仍有宽度。执行错误、跳过与缺失只改变计数和完整性，不改变差值。
下降门禁对通过、退化和证据不足给出不同退出码，两类评估各自判定。候选有执行错误、跳过或缺失，或者没有可配对的题时不会通过。
动作包括改变题数、采样数、通过率和允许的下降幅度，交换两侧，加入未完成的 Attempt，以及沿用同一 Attempt。

### 判定原因 {#verdict-causes}

观察 Attempt 首页与 `attempt.get`。每条导致失败的质量门都计入总数，并给出期望、实际和证据命令；通过的断言不列为原因。
动作包括组合通过与失败的断言，改变 matcher 和条目数量。

### 附件归档 {#attachment-archive}

观察附件清单、receipt、分块字节与 provenance。封存附件在源文件改写和 Record 搬迁后仍可精确回读。动作包括接纳文件、重写源、搬迁、分页和越界读取。

### 附件阅读 {#attachment-reading}

观察终端中的附件正文、JSON Evidence 与导出文件。文本原样可读且分页不切断字符，二进制内容不进入终端，导出文件与封存字节一致。
动作包括读取文本、JSON 与二进制附件，逐页续读和导出。

### 事件结果 {#event-outcome}

观察通用轨迹与内建 Agent 轨迹的事件结果。结果独立于事件类型筛选，没有结果的事件不当作成功，换筛选条件后旧续读位置失效。
动作包括按结果、类型和主体组合筛选，并续读。

### 附件失败 {#attachment-failure}

观察附件结果、已发布证据和可读 partial Record。非法输入、超限或取消保留此前已接纳附件，超时后的独立清理仍可封存诊断。动作包括注入流错误，取消、超时并关闭清理。

### 可移植轨迹 {#portable-trace}

观察公开轨迹摘要、证据 locator 与精确读回。搬迁前后摘要有界且身份和所指证据一致。动作包括执行多层操作，搬迁 Record 并重新查询。

### 工具命令续读 {#tool-command-readback}

观察 conversation 与 matcher ledger 中同一工具调用的命令分类、argv 预览和证据 locator。
命令预览最多使用 1 KiB，超出时交付省略字节数和全文入口。较长详情通过现有 evidence 续读逐页返回已封存的逻辑 argv。
动作包括读取不同归一方式和缺失原因，使用跨页参数，并拼接各页验证参数顺序和内容。
