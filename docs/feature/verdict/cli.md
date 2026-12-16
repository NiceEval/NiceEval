# Verdict —— CLI 预期反馈

CLI 没有改变 Assertion policy 的全局开关。Pass Eval 显示 Execution、Verdict（`passed` / `failed` / `errored` / `skipped`）和检查项；Score Eval 显示 Execution、Verdict（`scored` / `errored` / `skipped`）、Score 和评分项。各终态的完整终端形态见[用 gate 守住质量的输出案例](use-case/strict-quality-gate.md#终端输出案例)。

Pass 的 `failed` 指向 mismatched condition，`errored` 指向 execution 或 evaluator 问题，`skipped` 显示显式 skip 原因。measurement 显示实际值和 required threshold，不显示为 score。

Score 显示最终 `score`、`complete` / `partial` / `unavailable`、每项 `recorded` 或 `+n`、局部 condition 和 stop cause。触发显式 gate 归零时显示 `0` 分并附注 `zeroed by gate` 与原始累加值 `raw`。Score Eval 不显示 `passed` 或 `failed`，也不显示 max 或百分比。partial 显示已知下界与 Issue；unavailable 不伪造 `0`。

终端反馈、固定 View 与 `niceeval show` 共享同一份 `AssertionResult` operation result；它们不提供 export 面。
