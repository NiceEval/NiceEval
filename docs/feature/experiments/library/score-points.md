# 计分粒度

评分语义属于 Assertions 与 Verdict，不属于 Experiment。Experiment 只选择 Eval、展开 Attempt、保存
`evaluationKind: "pass" | "score"`，并让固定 Inspection 按题型读取正确的主读数。

一个 Experiment 的实际选择必须同型：要么全是 Pass Eval，要么全是 Score Eval。通过率与数值分数没有共同单位，
不能作为同一 Experiment 的主读数；混型在启动前作为配置错误拒绝。Inspection 仍按两种读数分别解释历史 Record。

Pass Eval 的主读数是四态 Verdict（`passed` / `failed` / `errored` / `skipped`）的通过率；Score Eval 采用纯分数制，主读数是最终 `score` 与 `scored` / `errored` / `skipped` 终态，不产出 `passed` 或 `failed`。显式 gate 不满足时最终 `score` 归 `0`（`zeroedByGate: true`）并直接以 `0` 参与汇总与排名，同时保留 `rawScore` 供审计。execution error 不会折成零，正常零分与 gate 归零的 `0` 分都是正式可比数值。

同一 Score Eval 的多个 `scored + complete` Attempt 按最终 `score` 取算术平均并显示 `complete / total`（触发 gate 归零的项以 `0` 计入均值与分母）。partial 不进入均值，只显示已知下界；unavailable 不产生数字。一个 config 的 `Total score` 是各 Score Eval 最终 `score` 的总和。

`points` 是 Score Eval 内 Assertion 的分值和计算单位，不是 Evaluation kind，也不是 Experiment 字段。
完整契约见 [Assertions · Score Eval](../../assertions/library/score-points.md)。
