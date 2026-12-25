# Assertions

Assertion 是一次 Attempt 内已经完成、可离线复核的检查事实。值比较、scope 检查、Sandbox 验证、资源限制和 Judge 都归一到 Attempt-owned 的 `niceeval.assertions` family。producer 在整个 Run 发布前封口它；Record、Verdict 与 Inspection 只读取已封口的事实，不重新执行 matcher 或作者代码。

NiceEval 的默认 Record Host 组合九个官方 family。Assertions、File Changes、Sources 与 Artifacts 保存各自具名事实。Agent Turns、Turn Contexts、Sandbox Commands、Runner Activities、Runner Diagnostics 保存五类 source receipt。

conversation、usage 与 source navigation 都只在读侧投影。第三方既可提供 Assertion criterion 的解释 schema，也可向自己的 Host 显式贡献独立 Attachment persistence；它不能修改 NiceEval 官方 family 的字段或借用其写入能力。完整 catalog、owner 与 closure 规则见 [Record architecture](../run/architecture/README.md)。

## Assertions 持久化什么

每个 entry 都有仅在本 Attempt Assertions Attachment 内稳定的 `entryId`。它是详情与导航的 identity，不从名称、数组位置、源码位置或证据内容推导，也不承诺跨 Attempt 相同。

| 字段组 | 必须保存的事实 |
|---|---|
| identity 与顺序 | 稳定 `entryId`，以及原始声明／展示顺序。 |
| criterion | 当前可证明的封闭 criterion；不可序列化的声明诚实标为 unavailable。 |
| materials | 有界 source/evidence、coverage 与 limitations；不复制高基数候选集合。 |
| evaluation | observed boolean/measurement/direct score/Judge result 与可选 O(1) collection receipt。 |
| decision | result、具名 reason 与 gate disposition。 |
| policy | 独立闭合的 requirement 与 condition；required 不从 gate/not-gate 反推。 |
| contribution | typed not-scored / earned / unavailable score contribution。 |
| explanationRetention | 有界 decisive/representative explanation；裁剪不改变其它字段。 |
| display | 作者给出的 label 与 groupPath。 |
| score unit | sealed score contribution 中的 `points` 与 earned 值；它是分值单位，不是题型。 |
| source navigation | 已执行 source site 的 `entryId`、role、位置与 Sources item join。 |

内建 criterion 是包定义的封闭判别联合，例如值比较、scope 状态、事件 occurrence、Judge measurement 和 Sandbox result。第三方 criterion 只能以自己的 `name`、版本化 `schemaId` 与 exact JSON `data` 表示；它不能冒充内建成员，也不能借此写入另一种 durable family。

可解释的 number 比较统一使用 `numeric-comparison`。显式值、`maxTokens`／`maxCost`，以及 collection numeric Match 的 cardinality，都由 `check` 提供被检查事实，由 Match 提供比较。领域包装不建立第二套 evaluator，也不公开事实 selector。

`materials.source` 与 `materials.evidence` 只保存安全、有界的 sealed Content。producer 通过 Session 的 `content.bytes()` 建立逻辑 handle；payload 不携带 inline/blob、digest path 或“最新状态”引用。coverage 与 limitations 必须随材料保存，不能由 reader 事后猜测。

高基数 collection 只保存计数与 complete/exhaustive/decisive receipt，并有界保留 decisive witness 与代表样本。native producer 不复制完整 candidates、tool occurrences、diff changes 或 Agent Judge trace。

Judge 的 measurement 属于 evaluation，输入属于 materials。只有 Judge 实际返回的 rationale/evidence/detail/citations 才能标为 available；未返回项分别是 unavailable/not-recorded。

## 不写入的运行时细节

作者调用图、evaluator 内部实现、memoization、求值控制流、未执行的源码和当前 worktree 都不属于 Assertions payload。它们可以变化；只要已保存 criterion、materials、evaluation、decision、policy 与 contribution 的含义不变，Assertions 事实不变。

`.require()` 和 detached async 都不改变 entry 的 sealed result，也不会凭空产生 `notReached` 条目或补零。已经执行的 assertion modifier 位置可作为 `sourceSites` row 保存；未执行源码不是持久事实。

## 源码导航

Assertion source site 不是 Source Navigation 的 row。`sourceSites` 仍是 `niceeval.assertions` payload 的一部分。
每一行只用本 Attachment 内的 `entryId` 关联一个已执行、role-tagged 的 source site，并以 `sourceItemId` 与 digest join 到 origin Run 的既有 Sources snapshot。它不复制 criterion、result、points、gate、source path、source blob 或控制流。

一个 entry 有多个 source site 也不形成多条 check 或 score contribution；权威 decision 与 contribution 始终按 `entryId` 只计算一次。Sources 内容仍只属于 `niceeval.sources` family 的 own closure，不能用同 path、digest 或 item identity 假装配对另一个 Run。

Assertion source site 与物理 send navigation 由固定的 [`attempt.sources`](../inspection/architecture.md#共享的固定-query-definition) operation 读取。它不会把 Record path、blob capability 或当前 worktree 交给 consumer。没有 matching site、Sources 不能形成可用值，或 join／坐标不能验证时，结果把该位置标为 `unmapped`；这只是局部读取结果，不能改变 Assertion、Verdict 或 Score。

## family Host 与 entry 局部隔离

Record family Host 对 Assertions 与 Sources 只报告四态：

| state | 含义 |
|---|---|
| `available` | exact value 和完整 own content closure 已验证。 |
| `not-recorded` | 该 owner 未写入此固定 family。 |
| `unsupported` | 该 family 或 schema 不属于当前固定 catalog。 |
| `invalid` | envelope、payload、closure 或 family 不变量不能验证。 |

当 Assertions 为 `available` 时，未知内建 criterion、未安装第三方 schema，或 criterion `data` 不符合其 schema，只让对应 entry 显示 `unsupported` 或 `invalid`；其余 entry 继续可读。只有无法建立 entry 边界、重复 `entryId`、超出全局限制或 envelope／closure 损坏时，整个 Assertions family 才是 `invalid`。

entry 的 material coverage 仍可为 `complete`、`partial`、`unavailable` 或 `not-applicable`。这是已经读到 payload 后的领域事实，不是 family Host 的第五种状态。required 材料的不可用会进入 Verdict fold；optional 材料保留事实而不伪造失败。

## Pass Eval 与 Score Eval

每个 Attempt 的 Verdict 都由 Core outcome、sealed Assertions 与显式 skip 在读侧确定性折叠为 `passed`、`failed`、`errored` 或 `skipped`。它不是独立持久事实；四态优先级见 [Verdict architecture](../verdict/architecture.md)。

`evaluationKind` 只取 `pass | score`，是 Eval 定义的输入，不是 durable family。Pass Eval 的主要读数是 Verdict。
Score Eval 从同一份 sealed Assertions 中的 `points`、earned contribution 与 rubric 在读侧形成 earned score 及其完整度。低分和零分不会成为 failed；缺少必要 score material 时保留 partial 或 unavailable，而不伪造 `0`。完整规则见 [Score Eval](library/score-points.md)。

## 作者入口

作者在观察结果的位置登记 Assertion：

```ts
const answerQuality = defineGrade("根据 question 评价 answer 是否准确、完整地回答问题。");
const question = "搜索资料并说明结论。";
const turn = await t.send(question);

t.check(turn.reply, includes("已完成"))
  .label("说明已完成");

turn.succeeded().label("Turn 完成");
turn.calledTool("search").label("调用搜索工具");
t.check({ question, answer: turn.reply }, answerQuality).gate(0.8);
turn.judge("这轮全部材料是否支持结论？", { evidence: "history" }).gate(1);
```

通用层拥有 Match、`check`、`judge`、`grade`、Assertion handle、受管 Judge 与审计。
应用层提供事实 reader 与领域断言。游戏的 `systemTwo`、`said`、`operations` 与 Agent 的 `usedNoTools`、`calledTool` 属于同一层；Agent 再适配各具体 Agent。
领域断言通过同一 Match 和 `check` 登记，不另建 evaluator。分层边界见 [Architecture](../../architecture.md#一个评估模型按应用组合上下文)。

`check(value, match)` 检查显式事实；`check(contextualMatch)` 从当前接收者的只读 ctx 读取材料或单个聚合事实。
链路追踪事实与会话事件均属于 Attempt 内建状态；`faithfulness()`、`contextRecall(truth)` 与 `llmCalls(match)` 作为 Contextual Matcher 直接读取上下文，无需外部手动提取变量。
`defineJudge` 与 `defineGrade` 返回真实 ScoreMatch，经 `check` 登记。`judge` 与 `grade` 就地写标准，不接受现成的 Match。
这些入口与 scope 方法都登记同一种 Assertion，handle 只配置该 entry。

`judge(question, { evidence })` 对一组完整证据提出验收问题。`evidence: "history"` 取接收者范围内的完整历史；
传入 ToolMatch、EventMatch 或业务 MaterialMatch 时只取全部命中项，例如 `t.judge(question, { evidence: saidMatch(...) })`。
它与普通 `judge` 的材料和提示不同，差别见 [Judge Library](../judge/library.md)。

`usedNoTools()` 是零参数领域断言，不接受额外 Match。它要求工具集合计数为 exact zero；未知集合不能证明没有发生。

Score Eval 使用 `handle.score(points)` 或 `t.score(points)` 写明贡献。后者仍形成一个 Assertions entry，criterion 为内建 direct-score，而不是不透明的分数旁路。Score Eval 折叠为 `scored`、`errored` 或 `skipped`，不产出 `passed` 或 `failed`；Boolean `.gate()` 与 measurement `.gate(minimum)` 形成显式归零门，条件不满足时最终得分归 `0` 并保留原始累加值与 gate 诊断。`.require()` 在条件不满足时停止当前流程，`t.skip(reason)` 跳过这次 Attempt。

### 每个结果都要有用途

作者函数正常返回后，NiceEval 检查每条 Assertion 是否影响结果。没有用途的结果会让 Attempt 成为 `errored`，错误列出源码行：

- Score Eval 中，每条检查都要有 `.score(points)`、`.gate()`、`.require()` 或 `.recordOnly()`。
- Pass Eval 中，每个 measurement 都要有 `.gate(minimum)`、`.require(minimum)` 或 `.recordOnly()`；Boolean 检查默认就是 gate。

`.recordOnly()` 用于诊断性检查。它的结果照常保存和展示，但不改变 Verdict 或分数，不满足、不可用和求值失败都是如此。
它与 `.gate()`、`.score()`、`.require()`、`.optional()` 互斥，之后只能设置 `.label()` 与 `.group()`。

`.require()` 已经停止、显式跳过或作者代码抛错时不做这项检查，因为后面的配置可能还没有执行。
需要停止但保留已得分数时，用普通 `if` 返回，见 [Score Eval](library/score-points.md)。

完整字段、封口、边界与读侧形成规则见 [Architecture](architecture/README.md)。

## 用户路径

- 确认结果与行为：[检查输出并在前提失败时停止](use-case/check-values.md)、[检查指定会话范围内的工具行为](use-case/check-tool-behavior.md)。
- 评价完成程度：[计分并设置质量门](use-case/score-with-gate.md)。
- 检查观测数值：[检查响应耗时与分位数](use-case/check-measurements.md)。

按公开 API 选择篇目，见 [用户路径索引](use-case/README.md)。

## 继续阅读

- [Library](library/README.md) —— 作者 API 和 handle 配置。
- [Value assertions](library/value-assertions.md) —— Match 与 refinement。
- [Scoped assertions](library/scoped-assertions.md) —— scope snapshot、`calledTool`、`notCalledTool` 与 `succeeded`。
- [Score Eval](library/score-points.md) —— points、rubric 与完整度。
- [Evidence](architecture/evidence.md) —— snapshot、refs 与完整度。
- [Source sites](architecture/source-sites.md) —— Assertions payload 内的源码位置与 Sources join。
- [Type reference](library/reference/README.md) —— 可编译的作者类型边界。
- [Record architecture](../run/architecture/README.md) —— 官方 family composition、closure 与 source-local read。
- [Verdict architecture](../verdict/architecture.md) —— 每个 Attempt 的四态折叠。
- [Inspection Architecture](../inspection/architecture.md) —— 固定 operation 与闭合结果。

## 性质

### 作用域与完整性 {#scope-and-completeness}

观察Turn、Session、Attempt 的判定结果。相同断言按各自范围判定，后来事件不追溯改变既有时点，不完整证据不能使负断言或上限断言可信通过。动作包括跨会话发送，变换证据完整性。

### 登记与停止 {#registration-and-stop}

观察封存条目、后续动作和 Verdict。条件不满足的 stop 立即中止，gate 只改变判定，重复等待复用同一条目。动作包括组合 Boolean、measurement、optional、gate 与 stop。

### 没有用途的结果 {#unused-results}

观察 Verdict、错误位置与记录的条目。未配置用途的结果使 Attempt 成为 `errored` 并指向声明行，只记录的结果在任何状态下都不改变 Verdict 与分数。
动作包括省略配置、在配置前停止、提前返回，以及让只记录的 Judge 不可用。

### 漏写 `await` {#missing-await}

`.require()` 只能停止等待它的代码。漏写 `await` 时后续步骤照常执行，NiceEval 在 `test(t)` 结束时等待这些检查完成，再判定 Attempt：

- 条件不满足仍按 gate 处理：Pass Eval 为 `failed`，Score Eval 的分数归 `0`；材料不可用或求值失败为 `errored`。条件满足不改变结果。
- 无论是否满足，都给出 `assertion-not-awaited` 警告，写明源码位置与要补的 `await`。`exp` 与 `show` 都显示它。
- 条件不满足后，继续登记检查会因停止状态而抛错；这个错误由漏写 `await` 引起，不另记为 `errored`。作者代码的其它错误照常为 `errored`。

漏写 `await` 的 `t.group()` 同样在结束时等待；它失败时给出同一警告，组内的作者错误使 Attempt 为 `errored`。
漏写 `await` 的 `t.send()`、`respond()`、`respondAll()`、`sendFile()` 与模拟用户的 `reply()`、`continue()` 也在结束时等待，无论成败都给出同一警告。Turn 失败按正常等待时的规则判定，Agent 或参数的错误使 Attempt 为 `errored`。
`test(t)` 因作者错误、`.require()` 或 `t.skip()` 提前结束时，不再等待这些 Turn。

`const check = handle.require()` 之后再 `await check` 是正常写法，不警告。

影响只限于所在的 Attempt，同批其它 Eval 不受影响。作者自己创建的 Promise（没有等待的 `async` 函数、`.then()` 的返回值）不在此列，由作者负责等待。

### 计分与顺序 {#score-order}

观察公开 measurement、weight、earned 和条目顺序。保留已经发生的给分及源顺序，封存后不重算。动作包括交错发送、matcher 打分、直接给分及前置停止。

### Sandbox 证据 {#sandbox-evidence}

观察公开 diff、命令证据、分页读取与判定。按声明窗口判定，大量文件与大文本完整保存，读取端分页呈现。动作包括在不同发送区间增删大量文件与大文本。

### 匹配与判定 {#matcher-outcomes}

观察公开判定、measurement 和要求。依 matcher 声明区分命中、未命中与非法输入。动作包括生成边界值、重复集合成员、深层对象及名称或结构化 ToolMatch。
