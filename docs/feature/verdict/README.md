# Verdict

Verdict 是一个 Attempt 的读侧终态解释。它把 Core `outcome`、sealed Assertions 和显式 skip 折叠为终态：Pass Eval 为 `passed`、`failed`、`errored` 或 `skipped`，Score Eval 为 `scored`、`errored` 或 `skipped`。

折叠从 execution outcome 和已封口的 Assertion facts 离线进行。它不重新运行 Match、不根据最后一个 Turn 推断，也不为 Judge 建立例外。

Score Eval 只以连续分数衡量完成度，不产出 `passed` 或 `failed`。显式质量门在 Pass Eval 中不满足时得到 `failed`，在 Score Eval 中不满足时将最终得分归 `0`（仍为 `scored`），同时保留各计分项累加值与触发归零的 gate 诊断。Assertions 的 `points` 只是 Score Eval 内的分值单位，不是 `evaluationKind`。

Core 是 execution outcome 的 owner，Assertions 是 condition 与 score facts 的 owner。是否复用由具名 reuse planning 在读取这些事实后，再比较 Core combined execution identity 与真实 Observability duration 决定；缺失或不完整事实形成 gap。

## 从哪里开始

- [Architecture](architecture.md)：Pass 与 Score 的终态折叠、事实 owner 和读取规则。
- [Assertions](../assertions/README.md)：断言怎样形成输入。
- [缓存与携带](../experiments/architecture/cache.md)：planner 怎样使用 Verdict 折叠与真实时长。
- [Inspection](../inspection/README.md)：查询怎样保留状态和完整度。
- [Insight](../insight/README.md)：页面怎样呈现状态和完整度。

## 性质

### 结局折叠 {#verdict-precedence}

观察 Verdict、退出码及最终分数。Pass Eval 按 errored、failed、skipped、passed 的优先级结算；Score Eval 按 errored、skipped、scored 结算，低分保留所得分数，显式 gate 不满足时最终分数归零并保留原始累加值与诊断。动作包括组合通过、失分、gate、停止与执行异常。
