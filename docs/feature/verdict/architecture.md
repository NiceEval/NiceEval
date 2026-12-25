# Verdict 与 AssertionResult

Verdict 是 read-side 对一个 Attempt 的 Core `outcome`、一份[判分](../replayable-grading/architecture.md#判分)的 sealed Assertions 和显式 skip 的确定性折叠。
它在读取这些源事实时产生，结果库不单独保存。由[归档](../result-retention/architecture.md#载入)载入的 Run 直接采用归档中的结论。

## 终态折叠

Pass Eval 折叠为四态 Verdict，Score Eval 折叠为三态 Verdict：

### Pass Eval（四态）

| 优先级 | 条件 | Verdict |
|---|---|---|
| 1 | execution error、实际取消，或 required Assertion unavailable / errored | `errored` |
| 2 | 任一 gate 的 sealed condition 不满足；Pass Boolean 默认 gate，measurement 需显式 `.gate(minimum)` | `failed` |
| 3 | 显式 `t.skip(reason)`，且没有更高优先级条件 | `skipped` |
| 4 | 其余情形 | `passed` |

### Score Eval（三态）

| 优先级 | 条件 | Verdict |
|---|---|---|
| 1 | execution error、实际取消，或 required Assertion（含 score source 与 gate source）unavailable / errored | `errored` |
| 2 | 显式 `t.skip(reason)`，且没有更高优先级条件 | `skipped` |
| 3 | 其余情形（所有声明的 contribution 与 gate 均可计算） | `scored` |

Verdict 不从最后一个 Turn、当前源码或 score 值猜测。`errored` 表示无法完成 execution 或必要材料；Pass Eval 的 `failed` 表示已经取得不满足 gate 的事实；Score Eval 的 `scored` 表示已完成评分并得到唯一有效分数。页面必须保留相应 Assertion 或 diagnostic，不能只显示状态词。

作者只能在 Assertion handle 上显式建立 gate。Boolean 使用 `.gate()`，measurement 使用 `.gate(minimum)`；没有全局 strict 或读取时提升。gate 不改变各 entry 自身的 sealed evaluation 或 contribution，也不自动停止作者控制流。Pass Eval 中 gate 不满足折叠为 `failed`；Score Eval 中 gate 不满足使整题最终得分归 `0`，Attempt 仍折叠为 `scored`。

## Core 终态的读取

显式 skip 只由当前判分的 `explicitSkipReason` 决定。原因随判分保存，重判可以增加或去掉 skip，不改写 Attempt。

Core `cancelled` 携带 `terminal.kind: "explicit-skip"` 时，执行本身不构成 execution error，也不单独产生 `skipped`。
`terminal.kind: "cancelled"` 表示实际取消，按 execution error 折叠。
较高优先级的条件仍决定 Verdict，此时判分照常保留 `explicitSkipReason`。

## Score Eval 的 Assertion score facts

Score Eval 从 sealed Assertions 读侧形成最终 `score`、原始累加值 `rawScore`、`zeroedByGate` 标记，以及 `complete`、`partial` 或 `unavailable` 完整度。完整度只说明数值是否可计算，不取代 Verdict：

| 情形 | Verdict | Assertion score facts |
|---|---|---|
| 所有 contribution 与 gate 可算，所有显式 gate 满足 | `scored` | `complete`；`score = rawScore`，`zeroedByGate = false`（包括合法零分）。 |
| 所有 contribution 与 gate 可算，任一显式 gate 不满足 | `scored` | `complete`；`score = 0`，`zeroedByGate = true`，保留 `rawScore` 与触发归零的 gate 诊断。 |
| execution error，或 required gate source unavailable / errored，但所有 contribution 仍可算 | `errored` | `complete`；保留 `rawScore` 供审计，不产生有效 `score`。 |
| execution error，或 required score source unavailable / errored，导致 contribution 不能全部计算 | `errored` | `partial` 或 `unavailable`；保留已知下界或缺失原因，绝不伪造零分。 |
| 显式 skip，且没有更高优先级条件 | `skipped` | 已封口 contribution 照实保存，标明 `complete`、`partial` 或 `unavailable`，不参与排名。 |

人读展示将 `scored` 标为 `scored` 或“评分完成”；触发 gate 归零时同时标注 `zeroed by gate` 与原始累加值 `raw`。`scored` 表示有效评分已完成，不隐含通过阈值，完整零分与 gate 归零的 `0` 分同样适用。`partial`、`unavailable`、`errored` 与 `skipped` 均不能使用该标签。

`points` 只是 Assertion 的分值／计算单位。`evaluationKind` 是当前 Eval 定义的输入。Score Eval 只有一个参与汇总、均值与排名的有效分数 `score`，不拆分第二套排名分数；`rawScore` 仅作审计与排查参考。

Score Eval 的显式 gate 失败时，`score` 固定为正式 `0` 并直接计入总分与均值，同时保留 `rawScore` 和具体触发归零的 Assertion 诊断。stop-only condition 不是 gate，触发 `.orStop()` 仅停止后续步骤，不归零分数，也不在 Pass Eval 中提升为 `failed`。

兼容 `ScoreResult` 按 canonical Verdict 投影：

- `scored`：`{ status: "scored", score: number, rawScore: number, zeroedByGate: boolean }`；
- `errored`：`{ status: "errored", completeness: "complete" | "partial" | "unavailable", rawScore?: number }`；
- `skipped`：`{ status: "skipped", completeness: "complete" | "partial" | "unavailable", rawScore?: number }`。

历史 Record 只按已封口的 gate disposition 与 requirement 折叠。历史 Score Record 中已封口的 gate failure 同样在读侧折叠为 `scored`、`score = 0` 与 `zeroedByGate = true`，不触发迁移或改写原 Record。

## 唯一 owner 与读时失败

Core Attempt 是 execution outcome 的唯一 owner，判分拥有的 `niceeval.assertions` family 是 assertion result 与 score facts 的唯一 owner。同一 Attempt 的每份判分各自折叠，不互相覆盖。Diagnostics 属于固定 Observability；其它固定 families 仍各自拥有 file changes、sources 与 artifacts。它们共同构成读取 Verdict 所需的固定 owner。

折叠前必须能读取 Core Attempt 和 sealed Assertions。任一非 available 的 Assertions 读取状态都不是领域 Verdict，也不能被替换成 `passed` 或 `scored`；planner 必须形成 gap。`errored`、`cancelled` 与 `interrupted` Attempt 也必须按其真实 Core outcome 折叠，不能由 assertions 洗成 `passed` 或 `scored`。

## Planner 与 Reports

reuse planning 从 frozen `RecordWriteSession.view` 读取 Core Attempt、Assertions 和 Observability。它以同一折叠得到 Pass Eval 的 `passed` / `failed` 或 Score Eval 的完整 `scored` 后，才可继续比较执行身份、判分身份与真实 Observability duration；缺失、partial、unsupported 或 invalid timing 一律不能采用。

Reports 通过声明的读模型显示由相同源事实折叠的 Verdict、相关 Assertion、Score 与 diagnostic，并将已取得的值写成闭合的 `niceeval.report-document/v1`。它经公开读取面取得事实，而不是猜测 execution outcome。

## 相关阅读

- [Assertions 架构](../assertions/architecture/README.md)
- [Score Eval](../assertions/library/score-points.md)
- [RecordAttachment](../run/architecture/README.md#recordattachment-与完整-blob-closure)
- [缓存与携带](../experiments/architecture/cache.md)
