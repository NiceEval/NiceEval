# 用 gate 守住质量

开放式质量检查先用代表性结果校准 rubric 和最低值。把最低值写在 measurement handle 的 `.gate(n)` 上，让已确定的要求参与 Verdict fold。

```typescript
t.judge({ question, answer }, answerQuality)
  .gate(0.8).label("回答质量");
```

measurement 低于阈值时 Attempt 为 `failed`；Judge 无法评估时 Attempt 为 `errored`，
不会把配置或网络问题伪装成 Agent 失败。

需要让依赖后续步骤在阈值不满足时停下的场景，在同一 handle 上 await `.orStop()`：

```typescript
const quality = t.judge({ policy, answer }, safetyQuality)
  .gate(0.9).label("安全质量");
await quality.orStop();
await t.send("继续执行下一步");
```

`.orStop()` 只停止当前 continuation。正常 stop 后 Attempt 仍按触发 Assertion 得到 `failed` Verdict。

计分制若要按质量比例贡献分数，使用 `.score(points)`：measurement `m` 贡献 `m * points`。同一项也可调用 `.gate(minimum)`；在 Score Eval 中，显式 gate 不满足时整题最终得分归 `0`（仍为 `scored`），同时保留原始累加值与未满足的 gate 诊断。

```typescript
t.judge({ task, explanation }, explanationQuality)
  .score(20).label("说明质量");
```

## 终端输出案例

以下是嵌入正式 `RESULTS` 或 Attempt detail 的最小字段片段，不是 `niceeval exp` 的独立完整输出。
Invocation 的结束标题、Run block 与下钻命令由 [Experiments CLI](../../experiments/cli/README.md#结束反馈与-receipt)
拥有；Attempt detail 的固定外层由 [Inspection CLI](../../inspection/cli.md#attempt-概览示例)拥有。`measurement`
始终同时显示实际值与 required threshold，不能被显示成 score。

### Pass Eval：通过、阈值未达、无法评估与显式跳过

```text
Verdict     passed
回答质量    measurement 0.92 · required ≥ 0.80
```

```text
Verdict     failed
回答质量    measurement 0.63 · required ≥ 0.80
```

`failed` 是已经取得的 gate condition 未满足；它不是 Judge、配置或 execution 的错误。

```text
Verdict     errored
回答质量    unavailable · Judge API key is not configured
```

```text
Verdict     skipped · benchmark input is not applicable
回答质量    not run
```

Execution 的真实错误仍由正式 Attempt detail 和结束反馈显示；它不改写成 `failed`。显式 skip 只有在没有
更高优先级错误时才显示为 `skipped`。

### Score Eval：完整分数、合法零分与 gate 归零

```text
Verdict     scored
Score       16 score · complete
说明质量    +16 · measurement 0.80
```

```text
Verdict     scored
Score       0 score · complete
说明质量    +0 · measurement 0.00
```

低分、measurement 为零与正常 `0` 分都是完成的可比较结果，不能隐藏为 unavailable。Score Eval 不产出 `passed` 或 `failed`；显式 gate 不满足时仍输出 `scored`，最终得分归 `0`，并保留原始累加值 `raw` 与触发归零的 gate 诊断。

```text
Verdict     scored
Score       0 score · complete (zeroed by gate, raw 12)
说明质量    +12 · measurement 0.60 · gate failed (< 0.80)
```

`zeroed by gate` 以正式 `0` 分计入均值、总分与排名，同时用 `raw` 与失败 gate 明细区分“零产出”与“违约归零”。

### Score Eval：部分事实、无可审计分数与显式跳过

```text
Verdict     errored
Score       ≥16 score · partial
说明质量    +16 · measurement 0.80
引用检查    unavailable · evaluation interrupted
```

```text
Verdict     errored
Score       unavailable
说明质量    unavailable · Judge API key is not configured
```

```text
Verdict     skipped · source document is empty
Score       6 score · complete
标题覆盖    +6 · matched
```

`partial` 只显示已封口 contribution 的已知下界及 Issue，绝不把下界当成完整分数。`unavailable` 没有
可审计的 earned 数值，因而没有 `0`。skip 前已封口的 contribution 照实显示，但该 Attempt 不参加排名。

## 边界

- Pass Eval 的 measurement handle 调用 `.gate(minimum)` 后，低于最低值使 Attempt 为 `failed`。未配置 gate 的 measurement 只保存 evaluation measurement。
- Score Eval 的 `.score(points)` 按 measurement 比例贡献分数，终态为 `scored`。低分保留所得分数；显式 `.gate(minimum)` 未满足时最终得分归 `0`，并保留 `rawScore` 与 gate 诊断。
- gate 无法评估（Judge 缺 key、证据不可用）为 `unavailable`，Pass 与 Score Eval 均为 `errored`，绝不折算成 `failed` 或伪造 `0` 分。

## 相关阅读

- [Verdict 与 AssertionResult](../architecture.md) —— Pass fold 规则。
- [Judge](../../judge/library.md) —— Judge evaluator 与配置。
- [Assertions · Score Eval](../../assertions/library/score-points.md) —— score contribution。
