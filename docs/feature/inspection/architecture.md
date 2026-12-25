# Inspection 架构

## Run → Inspection → Insight {#run-inspection-insight}

运行后的数据流由三个领域 owner 闭合：

```text
published Run and Attempt facts
  → Inspection fixed operation at PublicationCutoff
  → show / compare (text/json) | browser Worker → Insight SPA
```

- [Run](../run/README.md) 是持久领域事实的唯一 owner：已发布 Attempt、Planned attempt binding、状态与 absence。
- Inspection 是 selection、cutoff、member、denominator、coverage、limits、issues、Evidence 与 comparison 的唯一 owner。
- `show` 以对象、方面与 ID 寻址，是唯一的检查入口，按需交付终端文本或 `--json` 机器 document；`compare` 比较两组 Run。CLI 不接受手写 JSON request。
- [Insight](../insight/README.md) 只呈现闭合结果，不从 SQLite rows 或逐项结果重算业务语义。

默认 source 是项目内唯一 canonical `.niceeval/record-4.sqlite`；Run 为 `active` 时它已经包含 Run create 和全部已发布
Attempt。schema、WAL、staging 和 private generation 都是内部细节；调用方只选择 Run、Attempt、Experiment 或比较对象，
不选择内部 Record representation。

显式 `--record <file>` 只改变 source，不改变 Inspection selector。外部文件按 hostile import 完整验证：只有精确 current
schema、SQLite 完整性和 Run 领域不变量全部成立才进入同一 selector。旧 schema、损坏或部分可读都 fail closed，不迁移或
降级读取。项目内 source 的信任边界见[读取信任与成本](#读取信任与成本)。

## 固定 operation catalog

Inspection catalog 是读取语义与业务聚合的唯一 owner。它的穷尽 operation 包括：

- 当前项目：`project.get`；历史 Results、Experiment、Run：`overview.get`、`experiment.get`、`run.list`、`run.get`；
- Attempt 首页与下钻：`attempt.get`、`attempt.assertions`、`attempt.assertion.detail`、`attempt.assertion.image`、`attempt.trace`、`attempt.trace.keys`、`attempt.trace.detail`；
- Attempt 切片：`attempt.timing`、`attempt.usage`、`attempt.diff`、`attempt.sources`、`attempt.artifacts`、`attempt.artifact`；
- 比较：`runs.compare`。

catalog 不接受任意 SQL、关系遍历、JSON path、统计或公式。每个 definition 拥有具名 operation、穷尽 request、合法
selection、typed fact codec、browser-neutral selector 与确定的 result meaning。

`facts.ts` 是所有 operation 共用的 facts reader。它在读取开始时固定 source identity 与 `PublicationCutoff`；operation
不能另开 reader 或拥有 lifecycle。selection 只能使用领域 identity，不能暴露 cursor、rowid、文件位置或调用方 page size。

## 读取信任与成本

项目内 operational reader 信任 Host-owned ProjectDatabase 已由 writer 在 publication / Seal 事务验证的闭包。
打开只校验 当前格式标记与 exact schema，并以 BEGIN 固定 PublicationCutoff；不重新执行全库
quick_check、foreign_key_check 或全部 Run Seal 验证。实际读取的 Core、Attachment 仍严格解码并检查身份与关系。

外部或捕获 Record 必须在 private generation 完整验证后才可进入同一读取路径；seal/recovery 与显式完整性维护
继续拥有全量校验。此信任边界不承诺抵御同时篡改 Host-owned 本机 database 的攻击者。

读取成本与所选事实和输出成正比，不与无关 Record payload 总量成正比。精确 locator 和 Run 使用已有身份索引，只加载目标
及其引用 origin；Experiment 先筛选 Run metadata，再加载匹配 Core 与必要 origin，不读取其它 Experiment 的 collection 或 Content。

当前 Results 可以读取全部候选 Core，但附件只在 operation 请求对应 family 时读取、严格解码；未请求的 trace、Content 和 collection
不参与启动验证。固定 cutoff 身份来自 publication clock，分页与刷新不重新散列全部历史 Seal。成员与资源拼装使用身份索引。

## Run 读取

Run 的列表 operation 只有 `run.list`，详情 operation 只有 `run.get`。

| operation | selector | result | 缺失语义 |
| --- | --- | --- | --- |
| `run.list` | filters + opaque continuation | cutoff 内已创建且未删除的 Run 摘要、state 与 `published / expected` coverage | active 空 Planned attempt 是 pending；终态空 Planned attempt 带 absence reason。 |
| `run.get` | exact `runId` | identity、state、时间、expected/published/missing、Planned attempt bindings、Attempt locators、Verdict、score、coverage、usage、issues 与 limitations | ID 未命中是 selection missing；Run 命中但 Planned attempt 为空仍成功。 |

`run.get` 在同一 `PublicationCutoff` 一次形成：

- Run identity、state、Experiment identity、`startedAt` 与可选 `completedAt`；
- 创建时冻结的完整 expected Planned attempts，以及 expected／published／missing；
- 每个 Planned attempt 的 binding、Attempt locator、`origin | reference | null` relation；
- active 空 Planned attempt 的 pending，或终态空 Planned attempt 的 `absenceReason`；
- Verdict、score、coverage、usage，以及各指标自己的分母；
- Run diagnostics：派发前共享失败（任务构建、Sandbox 准备、Experiment before）各一项，含 `diagnosticId`、code、
  phase、安全错误正文与 `affectedPlannedAttemptIds`。关联只由诊断一侧持有：consumer 按 `plannedAttemptId` 找到
  `dispatch-failed` 的原因，Planned attempt member 不增加反向字段，也不在每项上复制正文；
- missing、partial、unavailable、truncation 与其它证据边界。

`state` 使用 Run 的 `active | completed | interrupted | failed` 生命周期。`completedAt` 只在 cutoff 已包含 Run 收口事实时提供，不取阶段性 Attempt publication 的时间。

`context` 只来自同一 cutoff 下已发布且严格验证的 Core。尚无已发布 Core 时，该字段缺席；零发布后收口的 Run 同样适用。读取不得从 staging、当前配置或默认值补造历史 context。

`missing = expected - published`。coverage 分母始终是 expected；pass rate、score 与 usage 只以已发布且相应指标 available
的 Attempt 为各自分母。Verdict 缺席不是 failed，指标缺席不是零。Show 或 View 不得 join 多份 result 补成另一种 Run 详情。

## Results、比较与 Attempt

本机当前 Results 由 `project.get` 一次关闭当前目标、结果可用性、缺口、历史入口和质量指标。
Experiment Host 拥有当前目标求值与适用性判断；Inspection 拥有闭合 result 及指标聚合；renderer 只做呈现。
Host 不把已聚合的历史 Overview 过滤成当前结果，也不将任意 consumer 提交的布尔 eligibility 当作可信判断。

`project.get` 使用 Host 为这次读取准备的完整冻结目标及适用性输入。两者与 facts 绑定同一 cutoff；
求值后输入发生变化时废弃候选并重新准备，不能混合两个目标版本。Result 附带 target identity，
只承诺这个目标与 cutoff 的判断，不声称它会随工作树变化自动更新。

这个 operation 不分配或发布 Run，不启动资源，不执行 adoption；当前读取能力不可用时返回具名错误。
固定历史 operation 不需要当前目标，即使源码删除、定义求值失败或本机没有项目也可读取。

历史 Results 由 `overview.get` 一次关闭 totals、Experiment aggregates、Eval cells、members、MetricValue、coverage、
issues 与 locators。

`run.list`、`overview.get`、`experiment.get` 和 `experiments.assertions` 默认在同一 cutoff 先选出每个 Experiment 最新的 Run。
按 `startedAt` 降序、`runId` 升序选第一项，再做分页或聚合。最新计划尚无可读取的 Core 时，不回退到旧计划。
本机 Run 列表按当前声明的位置与最新计划取交集，保留尚未确认源码等价的 Run 入口。成绩是否计入当前项目由 `project.get` 单独判定。
沿用的 origin 只用于还原选中的成员，不扩展选择范围和 Evidence。续读凭据绑定历史选项。

显式 `includeHistory: true` 或给出 Run 列表时，才在选中集合中按 `experimentId + evalId + attemptOrdinal` 选择各位置的最新 occurrence。
`project.get` 独立按当前目标判定可用性，显式请求历史时才补充旧位置与参照入口。
当前工作树、当前安装的候选与 execution identity 不参与 Record selection，
它们不影响历史读取。Node 文本、`show --json` 与 browser View 在相同 operation 输入及
`PublicationCutoff` 上得到同一个结果；当前 operation 还必须绑定相同 target identity。

每个 member、cell 与 aggregate 都带 USD cost `MetricValue`。它只汇总已发布且有可用成本的 Attempt，并保留 samples、total、
state、issues 与 refs。没有成本的 Attempt 不是零。

token `MetricValue` 优先使用 Adapter 持久化的每次物理调用输入总量。输入总量缺席时汇总不含缓存的输入量与已知缓存分项，
然后加上输出量。缺少必要分项时保留已知小计并标为 partial；没有 Adapter 用量与 Agent 用量事实时为 unavailable，不按零聚合。
`experiment.get` 只交付 exact Experiment 的 aggregate 与 cells。`runs.compare` 交付两侧的成员、按题差值、
excluded、issues 与 Evidence，请求带 `maxDrop` 时另有 `gate`。它不设比较模式：题目集合不同由 `evalsWithoutPair` 表示，逐次配对没有统计含义。
选择对象是 Run ID 或 Experiment ID，后者的成员与 `experiment.get` 相同。

### 按题比较的区间 {#paired-eval-difference}

`runs.compare` 的 `evalDifference` 以题为独立单位估计候选减对照的平均差值。同一题的多次采样先取平均，每题权重相同。

- 通过率：`passed` 计 100，`failed` 计 0，差值以百分点计。
- 得分：使用 Attempt 得分，差值以分计。该题满分取两侧出现过的最高值，因为提前停止的 Attempt 记录的满分较小。
- 同一题出现在一侧的多个 Experiment 时，只在两侧都有的 Experiment 内比较，再合成一题。

区间是解析计算，没有随机抽样，同一输入总得到同一结果。计算上限时，在各题差值之外加入一道未见过的题，它向上变动一步。
计算下限时，这道题向下变动一步。两端各取 95% Student t 界限，自由度等于题数，并截到每题平均满分的正负范围内。

“一步”是各题 `1 / 较少一侧的采样数` 的平均值乘以最高满分，即一次采样改变结果时一道题的变动。通过率的满分是 100。
得分没有固定步长：至少 6 题有变动且两侧采样数相同时，改用它与最大已观察变动中较小的一个，变动按该题满分折算。

这道题解决小样本的虚假确定性。20 题各 1 次且差值全为零时，朴素 bootstrap 与普通 t 区间的宽度都是零，这里得到约 ±14.7 个百分点。
下限大于零为 `better`，上限小于零为 `worse`，其余为 `inconclusive`。`inconclusive` 表示证据不足，不表示两侧相同。

`errored`、`skipped`、缺失和无完整得分的 Attempt 不进入平均值，在 `excluded` 中按侧计数。因 early exit 没有运行的位置不计为缺失。
`candidateGaps` 只统计对照可以比较的题上候选缺少的结果，供[下降门禁](cli.md#drop-gate)判断候选是否齐全。
同一 Attempt 被两侧沿用时，它不能证明自己与自己有无差别，所以从两侧去掉并计入 `sharedAttempts`。

样本按执行去重，不按 locator 去重：同一次执行的几份判分不是几次独立采样。

- 两侧是同一执行、判分不同：同样计入 `sharedAttempts`，不进入差值与门禁，另在 `sameExecution` 中列出两侧的 locator、Verdict 与得分。
- 一侧的多个 Run 含同一执行的几份判分：只算一个样本，采用创建较晚的 Run 发布的那份。
- 两侧执行不同、判分身份也不同：照常计入，并在 `criteriaChangedEvalIds` 中列出这些题，说明差值中混有判据变化。

没有可比的题时，`noPairReason` 给出原因。两侧全是同一批执行且至少一份判分不同时为 `same-executions`，其余为 `no-usable-samples`。

方法假设题与题相互独立，同一题的采样也相互独立。使用结论时注意以下局限：

- 题少时偏保守，区间宽于 95% 所需，较小的真实差距会得到 `inconclusive`。
- 每题多次采样只能减少该题的随机误差。结论适用于已比较的题；罕见且结果相反的题没有被抽到时，区间不反映它。
- 执行错误若与质量相关，排除后的差值会偏向错误较多的一侧。因此候选结果不齐全时，门禁不会判为通过。
- early exit 在首次通过后停止，会使单题通过率偏高。两侧应使用相同的 early exit 设置。
- 通过率与得分各有一个 95% 区间，没有做多重比较校正。
- 各题满分相差很大时，满分高的题对平均分影响更大，区间也更宽。

门禁用同一个区间判定，规则见[下降门禁](cli.md#drop-gate)。真实下降恰好等于门限时，误放行与误拦截的比例各约 2.5% 或更低。
`needed` 假设新增结果与现有结果相似，由同一公式推算，最多推算到 1000；它是规划用的估计，不是保证。

Attempt operation 都使用 canonical locator。`attempt.get` 交付身份、outcome、Verdict、score、Assertion 索引、Evidence
coverage、limitations、section states、诊断条目与 `stoppedAt`。sources、trace、timing、usage、diff 和 artifacts 各自关闭一个固定 evidence
切片；detail 只接受 outline 暴露的稳定 `entryId`、`itemId`、`toolOccurrenceId` 或 `commandId`。

required shape 缺失是 typed protocol error。只有 operation 声明的 empty、partial、unavailable、invalid、omitted 或
truncated 才是可呈现的领域状态。selector 不从当前工作树、相邻项、文本相似度或显示位置补配事实。

MetricValue 保留 state、value、samples、total、basis、issues 与 refs。pass rate 的 classified denominator、points 的
earned/possible、USD cost，以及 member/cell/aggregate score 都由 selector 关闭；renderer 只 decode/relabel。Insight 的
Results 散点图只把已关闭的 USD cost 作为横轴，并把已关闭的 pass rate 或 score 作为纵轴。

Score 指标汇总所有 `scored + complete` Attempt 的最终 `score`。正常零分与触发显式 gate 归零的 `0` 分（`zeroedByGate: true`）都作为正式数值计入样本数、均值、总分与排名，同时在明细中保留 `rawScore` 与 gate 诊断。`partial` 与 `unavailable` 不补零，也不算完整评分样本。

## Source adapter 与交付边界

Node adapter 为 `niceeval show` 和 `niceeval compare` 打开短寿只读连接；本机 Insight Host 拥有 generation-bound
connection 与 statement lifecycle。固定历史路径调用 `selectInspectionOperation(facts, operation)`。
`project.get` 另接收 Experiment Host 生成的冻结当前输入；其 owner 规则见[当前结果可用性](../experiments/architecture/cache.md#当前结果可用性与执行选择)。
浏览器只消费 Host 交付的正式 result，不加载项目模块、不重新计算适用性。仅有 Record 的 Preview 显式显示历史 Results。

每个 result envelope 包含 operation、source identity、`PublicationCutoff`、selection、
limits、issues、Evidence 与 result。source provenance 不含物理路径。Node operation 在编码前关闭 reader 与内容 handle；
浏览器在切换 cutoff 后释放旧 generation。

列表与重 payload 使用 bounded domain page。
读取身份包含同一 pinned transaction 内的 publication clock。Run 创建、Attempt publication 和 Run 收口都改变该身份；仅散列已发布 Core 不能表示生命周期变化。

opaque continuation token 绑定 operation、canonical request、source identity 与 `PublicationCutoff`。
任一变化都返回 restart-required，不能把不同 cutoff 的页拼成一个结果。

Inspection 拥有已发布事实及冻结当前输入的选择、解释与闭合 result。当前目标求值及沿用资格属于 Experiment Host。
人读 navigation、drawer、语言、Preview、session 与刷新属于
[Insight](../insight/README.md)；Run publication、收口、retention 与物理回收属于 [Run](../run/README.md)。

## 附件分块读取

`attempt.artifacts` 用 `{ locator, offset?, limit? }` 列出附件 metadata。offset 默认 0，以条目计；
limit 默认且最多 128，必须为正安全整数。响应 `artifacts.value.artifacts` 与 `artifacts.collection.items`
是同一页条目，包含 `artifactId`、`label`、`mediaType`、`byteLength`、`sha256`。

每页 metadata 数组同时受 128 KiB 序列化 UTF-8 JSON 预算限制，完整保留标签；
`artifacts.collection` 的 `total` 是总条数，`nextOffset` 指向下一条，否则为 null，`hasMore` 明示剩余页。
客户端按返回的 nextOffset 继续，不能按请求 limit 自增。offset 等于 total 返回空末页，超过 total 则拒绝。
`value.collection` 仍表示整个采集的 complete 或 partial 状态，不表示当前页状态。


`attempt.artifact` 用 `{ locator, artifactId, offset?, limit? }` 读取同一 origin Attempt 的附件。
`offset` 和 `limit` 以原始 bytes 为单位；offset 默认 0，limit 默认 64 KiB、最大 256 KiB，且必须是正 safe integer。
offset 必须是非负 safe integer。这里的字节区间属于附件领域读面，不暴露存储页或物理 chunk 身份。

成功 document 的 `artifact` 字段为
`{ state: "available", artifactId, name, mediaType, byteLength, sha256, offset, base64, nextOffset }`。
base64 是当前区间的标准 base64，供机器读取；metadata 描述整件附件。
文本类附件的区间止于完整的 UTF-8 字符，因此可能比 limit 短至多三个字节；文本视图按[产物正文规则](cli.md#下一步与-links)显示。
还有内容时 nextOffset 指向下一字节，否则为 null。
offset 等于 byteLength 时返回空 base64 与 null；超过 byteLength、limit 为零或超过上限都形成 `inspection-request-invalid`。
附件 ID 不存在时同一成功 envelope 返回 `{ state: "not-found", artifactId }`。

读取沿 locator 查找 exact origin，校验 artifact descriptor、content metadata、总字节数与完整 SHA-256。
实现逐块读取并校验，只保留请求区间，不把整件附件预载入内存。错误 origin、损坏内容或不一致的 metadata 形成
`inspection-record-integrity-failure`。carry 与历史 locator 继续读取已发布 origin bytes，不读取外部路径或当前应用文件。

附件继续使用既有 artifacts family 与 bytes content；新 operation 不改变历史附件的持久解释。

## 模型用途与费用读取

`attempt.usage` 在同一 PublicationCutoff 上读取 origin Run 配置及其账本。v3 的非空 modelRole 必须引用该 origin 配置，错误引用返回 invalid。
物理贡献按 origin Run、origin Attempt、application、callId 识别，不以用途或模型去重。

configuredModels 为 available bindings 或 not-recorded。bindings 按用途键排序，每项含 modelRole、model、reasoningEffort、recordedCalls。
计数读取全部合法封存调用；完整空账本为 0，缺源或 invalid 为 null，不依据预览缺席判断未调用。

modelGroups 含 basis、state、groups、totalGroupCount、groupsTruncated、omittedGroupCount。
普通 Adapter 的 basis 为 recorded-calls，各组按 modelRole/provider/model 精确三元组区分，null 排在字符串前。
每组含 recordedCalls、tokens（inputTotalTokens/outputTokens/totalTokens）和官方 effective costs，完整性与已知小计分别保留。

全部已封存调用参与统计。modelGroups 每页 64 组，调用列表每页 128 条，超出时给出精确省略数与 `continuation`；分页不影响聚合。
cacheRead 与 [Adapter Library](../adapters/library/README.md#缓存读取率) 使用相同纯投影，含 total、roles 与 models。
该报告基于全部调用聚合；cacheRead 分组同样按固定页大小分页，完整性由生产者 seal 声明单独判断，旧版账本不推断完整。
`cacheRead` 每页最多返回 64 个角色组和 64 个模型组，`omittedRoleCount` 与 `omittedModelCount` 给出各自的剩余数。
将 `usage.continuation` 交回同一 `attempt.usage` 请求，读取各集合的下一页。已读完的集合在后续页为空。

`turnCacheRead` 从同一 Attempt 已封存的 Turn 观测计算，包含 `basis`、`state`、`value`、`reason`、`coveredTurns` 与 `missingTurns`。
它读取完整封存的观测，不受 `turns` 与 `observations` 预览上限影响。公式及缺失规则见 [Adapter Library](../adapters/library/README.md#缓存读取率)。

Agent 为 reported-sends 与 physical-call-identity-not-recorded，不把配置模型或 Adapter 名称当作实际物理事实。
已封存的请求或 token 观测会细化应用费用缺口，仍不足以证明物理调用集合或完整金额。

judgeUsage 读取同一 origin Attempt 的独立物理调用账本；旧缺源为 unavailable，完整空账本为已知零调用，指标完整性独立于调用集合完整性。
totalCosts 包含 state、values（currency/value/source）、missingSources 与 gaps，按币种汇总全部应用与 Judge 已知金额。gaps 中缺价模型名单按 [CostGap](cli.md#judge-用量与总费用) 的页规则分页，名单总量与单个模型名都不设上限。
两者均完整时为 complete；有缺口且有已知金额（包括明确零）时为 partial，否则 unavailable。不推断应用与 Judge 的合并总调用数。
Judge 调用、价证、有界预览与摘要的穷尽形状见 [Query 契约](cli.md#judge-用量与总费用)。

费用区间基于完整 Judge 账本的封存价证计算，随 Attempt 与 Experiment 汇总逐层聚合。

既有 totals.costs 和 costUSD 仍表示应用费用，不改变历史口径。价格匹配仍按模型字符串，不声称独立 provider/model 定价。

`experiment.get.modelUsage` 复用已选成员的 origin Attempt usage，按 origin 去重，不合并不同历史配置。
它含 attempts（locator、originRunId、usage、可选 otherGradings）、totalAttemptCount、omittedAttemptCount、unresolvedAttemptCount。

otherGradings 列出同一执行另外被选中的判分，每项含 locator 与它自己的 judgeUsage；usage.totalCosts 已包含它们的 Judge 费用。

usage 仅含 state、configuredModels、modelGroups、judgeUsage、totalCosts、totals，不重复调用预览。
每页返回按 originRunId/locator 排序的 64 个 Attempt，超出时给出 omittedAttemptCount 与续读 `continuation`；未找到的成员单列。Judge 使用不含 calls/priceReceipts 的摘要。

experiment.get 的单页 JSON 响应预算为 4 MiB，这是页大小而不是数据上限；完整 aggregate/cells 保留逐断言证据完整度。
每页以完整 Attempt 摘要为单位，`omittedAttemptCount` 给出精确剩余数。
将 `experiment.modelUsage.continuation` 交回同一 `experiment.get` 请求，读取其余 Attempt。
分页保留摘要中的金额与完整度。


## Judge 用量投影

Inspection 在同一 origin Attempt 和 PublicationCutoff 读取应用与 Judge 附件，引用 Run 不复制或重复计算 origin。
缺 Judge family 为 unavailable；已被当前 reader 接受的 family 编码损坏为 invalid。
旧 Record 在 reader session 形成前遵守 unsupported-format 边界，不强行降为局部 judgeUsage.invalid。
新完整空账本证明零发送；历史没有 family 时，即使没有 QA 或存在成功 audit，也不能补造空账本。

全部 calls 与价证参与 totals，预览只控制返回行。请求集合、token 与费用各自保留完整性，unknown outcome 不抹去独立已知金额。
完整空账本的 requests/tokens 为 0、observationCount 为 0，costs complete、values=[]、totalCalls=0。
collection complete 不能代替 token/cost 完整度，也不证明服务端已经停止。
预览按 entryIndex、logicalOrdinal、transmissionOrdinal 排序，调用与其价证作为完整单元保留前缀；金额不从截断预览求和。

公开调用行保留正式 entryId，使用当前 locator 与 entryId 下钻 assertion.detail，由身份查找固定 origin。
断言正文或审计不可读时仍保留已验证的账本金额与调用，不让费用完整性依赖审计解码。
文字材料 detail 的 projector 与最终交付采用同一个 [断言详情分页规则](cli.md#从-attempt-outline-下钻到一项详情)。`attempt.assertion.detail` 支持 `projection: "compact" | "full"`。`compact` 模式仅交付判定结果、分值与理由，省略原始材料全文并给出读取入口；`full` 模式中超过页大小的材料与审计按 `continuation` 逐页交付，不因规模失败。
show 人读 preview 不改变完整 content 或容量诊断。

TotalCosts 对同币种使用精确十进制定点累加，不换汇。missingSources 固定 application、judge 顺序，无重复。
任一 owner 不完整都列入缺口；有缺口且有已知金额（含明确零）为 partial，否则 unavailable。
完整且没有收费调用可以 values=[]，不凭空制造某个币种的零回执。应用 totals.costs 与 costUSD 仍是原应用口径。

Show 与 View 只呈现 [公开费用结果](cli.md#judge-用量与总费用)，不另建价格计算或 Provider 解码。
实验用同一 costSummary，不从 modelUsage 的 64 项展示预览相加。


## 实验总费用与应用完整性

`experiment.get.costSummary` 使用 `scope: "latest-recorded-attempts"`，包含 `totalCosts` 与 `coverage`。
每个 experimentId、evalId、attemptOrdinal 选择最新已发布计划 Attempt，排序使用 completedAt、startedAt、runId。
未重跑计划 Attempt 保留其最新结果，替代的旧执行不累计；该范围不表示一次 invocation 或全部历史支出，也不读取当前源码删除旧 Eval。

coverage 包含 plannedAttemptCount、recordedAttemptCount、originAttemptCount 与 missingAttemptCount。
完整度分为 completeAttemptCount、partialAttemptCount、unavailableAttemptCount。
后三种完整度计数以各 origin 的 totalCosts.state 为准，合计等于 originAttemptCount。
recordedAttemptCount 与 missingAttemptCount 合计等于 plannedAttemptCount。

读取直接承接已选计划 Attempt 的 originRunId 与 attemptId，在同一 PublicationCutoff 上定位原始账本，不经 locator 历史引用发现。
按 originRunId 与 attemptId 去重，从全部所选原始账本汇总。两个计划 Attempt 选中同一执行的不同判分时，应用用量只计一次，Judge 用量按判分各计一次；
失败、错误或复用结果不因 Verdict 被排除。
无法定位的计划 Attempt 保留 application 与 judge 缺口，不能将预算错误伪装为缺源。

同币种使用精确十进制相加，不换汇。完整时为总费用，缺项时为已知小计，并保留有序 missingSources。
聚合先于 modelUsage 的分页；明细分页不删金额或币种，也不因规模返回 evidence-budget-exceeded。
Show 与 View 从同一 costSummary 展示范围、总额和完整度，各 Attempt 的后续明细不参与客户端求和。

应用 usage family 的 complete 表示 Adapter 显式确认调用集合完整。
只解码当前 usage payload；旧格式由整个 Record 的格式准入拒绝。
当前 reader 检查用途引用属于 origin Run 的配置。未声明的新账本也保持缺口；已知零金额不等于未知。

## Note 读取与聚合

`attempt.get` 的 `notes` 返回所选 Attempt 的 Note 列表，保留调用顺序、label、value 与可选 unit。
缺少 `attempt-note` family 的历史 Attempt 返回 `[]`。
`experiment.get` 的 `notes` 按同一 label 与同一 unit 聚合当前选中 Attempt 的数值 Note，返回 count、min、median、p90、max。
无单位与有单位分别统计；`null` 和非数值不进入聚合。Notes 不影响 Assertion、Verdict、score 与 coverage。

## 历史成本重计价 {#historical-repricing}

`attempt.reprice` 在固定 PublicationCutoff 上，以 exact Attempt locator 和显式 `pricing` 价格表计算只读估算。
它读取完整的 Adapter 与 Judge 用量账本，不从展示预览、send 数或旧金额反推 token，也不写 Record。
原 Verdict、usage、execution、diff、provider reported cost 与历史 price receipt 保持不变。

价格表按请求模型精确匹配，找不到时使用同 provider 的 `provider/*`；不读取当前项目配置或内置价格目录。
每项声明 USD 每百万 token 的 inputPerMTok、outputPerMTok，以及可选 cacheReadPerMTok、cacheWritePerMTok。
价格必须是有限非负数；source.id 与可选 source.asOf 标识本次估算使用的价格版本。价格表项数不设上限。

响应的 `repricing` 包含 application、judge 两个独立计价分项及 total。每个分项保留 collection、全账本 callCount、
逐调用 estimates 与 missingCallIds；estimate 使用既有四个互斥 token 桶、精确十进制金额与价格 profile digest。
即使调用已报告金额，也按显式价格产生独立的假设估算；原金额保持不变。

账本缺失或无效时不生成零金额。缺模型、价格或 token 时保留缺口；已知零 token 可以贡献零费用。
只有当前完整账本的每个调用都能完整计价，该分项才为 complete；历史 Adapter 账本不能升级完整性。
两个分项均 complete 时 total 才为 complete，否则已知金额仅为 partial 小计；没有可计价金额时为 unavailable。
完整空账本贡献精确零；不存在的 Judge 账本仍是缺口。金额不换汇、不外推未知调用。

逐调用 `estimates` 与 `missingCallIds` 按与 `attempt.usage` 相同的页大小分页。
两种来源各自交付 `omittedEstimateCount` 与 `omittedMissingCallIdCount`，表示对应集合的剩余数。
将 `repricing.continuation` 交回同一请求，保留原 Attempt locator 与价格配置。
验收从已安装的 `show @<locator> usage --reprice` 入口使用两个价格版本读取同一 Attempt，核对新估算与完整性，并比较读取前后的公开历史结果。

## State 事实投影

`attempt.get` 成功 document 的 `attempt.sandboxState` 与 `run.get` 的 `run.value.sandboxState` 使用 [State 结果形状](../state/library.md#结果形状)，共享 `niceeval/run` 的严格 Schema。
Inspection 以同一 PublicationCutoff 读取 Attempt context 与所有 State execution；不能只保留 lineage 最后一代，也不访问 operational checkpoint。
固定 Run 的 portable 读取只依赖封存事实；缺失为 unavailable，不补 fresh、零次写入或成功保存。

### 运行中的来源读取

`attempt.sources` 沿 exact origin Run 的 Sources manifest 解析 `sourceItemId` 与 sha256。
Run 内来源按 `(path, sha256)` 去重，同 path 的不同快照都保留，并通过 Attempt 的 source-site 引用区分。
读取只使用已持久化的来源，不依赖 Run 结束或当前 worktree；旧的 Run-owned 扁平 manifest 继续可读。
