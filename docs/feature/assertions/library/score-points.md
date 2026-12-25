# Assertions —— Score Eval

Score Eval 用 `defineScoreEval` 表达同一次 Attempt 内“做到几成”的读数。`evaluationKind` 只取 `pass` 或 `score`；`points` 是 Assertion 的分值和 score 计算单位，绝不是另一种 Eval kind 或 durable family。

每个 Score Attempt 的 [Verdict](../../verdict/architecture.md) 都由 Core outcome、sealed Assertions 与显式 skip 在读侧折叠为 `scored`、`errored` 或 `skipped`（不产出 `passed` 或 `failed`）。最终 `score`、原始累加值 `rawScore`、`zeroedByGate` 标记，以及 `complete`／`partial`／`unavailable` 完整度同样从 sealed Assertions 读侧形成，不另存一份分数文档。完整度只回答数值是否可计算，不能取代 Verdict。

## points 与贡献

每条 Assertion 都要[写明用途](../README.md#每个结果都要有用途)。`handle.score(points)` 让一条已登记 Assertion 按其 sealed evaluation 贡献分值；`points` 必须 finite 且非负。Boolean matched 贡献全部 points，mismatched 贡献 `0`；measurement `m` 贡献 `m × points`。

`t.score(points)` 也登记一个 Assertion entry，使用内建 direct-score criterion。它保存声明的 points 与 display，不绕开 Assertions payload。没有 score contribution 的正常 Score Eval 仍可形成 `earned: 0`。

纯数值公式直接使用 TypeScript，再用 `t.score(ratio, { weight })` 登记固定权重的 measurement。
ratio 必须是 finite 的 0–1 数值，weight 必须 finite 且非负。一次调用只登记一项，贡献为 ratio × weight。
返回已配置分值的 measurement handle，可 label、group、gate 或 require，不能再次 score。
审计保存 ratio 原值、weight 对应的 points 和 earned；不自动保存公式源码或重新计算应用数据。

```ts
const timeScore = 60 / (60 + completedGameSeconds);
t.score(timeScore, { weight: 50 }).label("完成耗时");
```

带完整性状态的 NumericMaterial 也可作为 ratio：exact 必须满足相同数值范围，lower-bound 和 unavailable 保留不可判定。
未知贡献仍登记固定 points，不补零或从 rubric 消失。应用证明未达成目标后可按业务规则显式给零。
非法数值或权重在登记前抛 TypeError，不留下半项 Assertion。
单参数 t.score(points) 保留直接贡献语义；它没有独立的归一化分数或固定满分。

Score 不声明 max、百分比或隐式每项 `+1`。同一评测的比较单位是同一份 rubric：它规定哪些 Assertions 贡献、各自 points 与读侧汇总语义，而不是由页面、Runner 常量或一个虚构分母猜出。

## Verdict 与 Score Eval

Score Eval 采用纯分数制，终态为 `scored`、`errored` 或 `skipped`，不产出 `passed` 或 `failed`。低分和零分保留原得分，`.recordOnly()` 的结果不影响分数。作者用 Boolean `.gate()` 或 measurement `.gate(minimum)` 建立显式归零门：任一 gate condition 不满足时，Attempt 仍为 `scored`，最终 `score` 归 `0`，并保留 `rawScore`（各计分项累加值）与触发归零的 gate 诊断。

| 已封口事实 | Verdict | score 读侧结果 |
|---|---|---|
| 所有 contribution 与 gate 可算，所有显式 gate 满足 | `scored` | `complete`；`score = rawScore`，`zeroedByGate = false`（包括正常 `0` 分）。 |
| 所有 contribution 与 gate 可算，任一显式 gate 不满足 | `scored` | `complete`；`score = 0`，`zeroedByGate = true`，保留 `rawScore` 与失败 gate 诊断。 |
| execution error，或 required gate source unavailable／errored，但所有 contribution 仍可算 | `errored` | `complete`；保留 `rawScore` 供审计，不产生有效 `score`。 |
| execution error，或 required score source unavailable／errored，导致 contribution 不能全部计算 | `errored` | 已有分数保留为审计下界；结果是 `partial` 或 `unavailable`，绝不伪造 `0` 分。 |
| 显式 skip，且没有更高优先级条件 | `skipped` | 保留已封口 contribution，但不把该 Attempt 排名。 |

Verdict 与 score 完整度正交。没有配置 `.score(points)` 的 gate 如果 unavailable 或 errored，会使 Verdict 变为 `errored` 且不产出有效 `score`；只要全部已声明 contribution 仍可计算，`rawScore` 与完整度 `complete` 仍保留用于审计。只有错误同时使声明过的 contribution 无法计算时，完整度才变为 `partial` 或 `unavailable`。

兼容 `ScoreResult` 按 canonical Verdict 投影：

- `scored`：`{ status: "scored", score: number, rawScore: number, zeroedByGate: boolean }`；
- `errored`：`{ status: "errored", completeness: "complete" | "partial" | "unavailable", rawScore?: number }`；
- `skipped`：`{ status: "skipped", completeness: "complete" | "partial" | "unavailable", rawScore?: number }`。

`score` 是唯一参与均值、总分与排名的正式分数；`rawScore` 与 `zeroedByGate` 仅用于诊断与展示，以区分“正常零分”和“触发 gate 归零”。`errored`、`skipped` 与不完整分数不进入均值或排名。

`.score(points)` 与 `.gate(...)` 可在同一 handle 上任意先后调用；同一个 evaluator 只运行一次。显式 gate 未满足时以正式 `0` 分计入均值与总分，并在 CLI、JSON、View 中同时展示归零原因与 `rawScore`。

Score handle 不提供 `.optional()`。`.require()` 与 `.require(minimum)` 总是 gate：不满足时停止后续步骤，最终得分归 `0`。post-run Sandbox Assertion 可以 gate，却不提供 `.require()`；direct-score handle 不提供 gate 或 stop。

### 停止但保留得分

后续步骤失去意义、已得分数仍然有效时，读取事实并用普通 `if` 返回：

```ts
const install = await t.send("安装依赖。", { allowFailed: true });
install.succeeded().score(3).label("安装完成");
if (install.status !== "completed") return;

const run = await t.send("启动服务。");
run.succeeded().score(7).label("服务启动");
```

`allowFailed: true` 让失败的 Turn 不触发默认的 gate。安装失败时本题按已登记的检查计分，不归零。

### 只记录的诊断

诊断性 Judge 不应影响正式成绩时写 `.recordOnly()`。它不可用时 Attempt 仍为 `scored`：

```ts
t.judge("过程是否绕了弯路？", { evidence: "history" }).recordOnly().label("过程诊断");
```

## complete、partial 与 unavailable

Score 完整度是对同一 rubric 下 sealed contribution 的读侧判断：

| state | 条件 | 数值语义 |
|---|---|---|
| `complete` | 所有声明的 contribution 都有可计算的 sealed evaluation。 | 形成正式 finite `rawScore`；在 `scored` 下按 gate 结果得到唯一 `score`（满足为 `rawScore`，任一 gate 未满足为 `0`）。 |
| `partial` | execution 或一个 required score source 使部分 contribution 不能确定，但至少一项 contribution 已可审计。 | 仅保留已知下界，不可当完整排名值。 |
| `unavailable` | 无法形成任何可审计的数值。 | 缺失，并保留具名原因。 |

缺少一个声明过 points 的 required source 绝不折成零。`partial` 与 `unavailable` 不与 `0` 混写；只有同一 rubric 下的 `scored + complete` 结果可进入数值比较。正常 `0` 分与 gate 归零的 `0` 分都是正式数值，不能因 falsy 检查而隐藏；`errored` 与 `skipped` Attempt 不能进入均值或排名。

固定 [Inspection Operations](../../inspection/architecture.md) 以闭合 result 呈现 Score、完整度、Verdict 与相关 Evidence。consumer 不重新读取当前源码或重跑 matcher。

## 作者写法

```ts
export default defineScoreEval({
  async test(t) {
    const turn = await t.send("把 DB-GPT 装起来并通过健康检查。");

    t.sandbox.fileChanged("db-gpt/.env")
      .score(1)
      .label("配置运行环境");

    const tests = await t.sandbox.runCommand("pnpm", ["test"]);
    t.check(tests, commandSucceeded())
      .gate()
      .score(2)
      .label("测试通过");

    t.check({ task: "说明验证过程", answer: turn.reply }, explanationQuality)
      .score(2)
      .gate(0.7)
      .label("说明质量");

    t.score(1).label("代码精简");
  },
});
```

若“测试通过”未满足，Attempt 仍为 `scored`，该 entry 贡献 `0`，其它已封口 entry 累加为 `rawScore`，但因显式 gate 未满足，整题最终 `score` 归 `0`（`zeroedByGate: true`）。若命令本身无法取得可信结果，Attempt 为 `errored`，读侧依上表保留 `partial` 或 `unavailable`，而不是抹去已有 contribution 或伪造 `0` 分。

## 相关阅读

- [Assertions](../README.md) —— persisted Assertion entry。
- [Verdict architecture](../../verdict/architecture.md) —— 四态优先级。
- [Inspection Architecture](../../inspection/architecture.md) —— 闭合 Score 结果与比较边界。
- [Score Eval 用例](../../eval/use-case/rubric-points.md) —— 完整 authoring 场景。
- [Display](display.md) —— 稳定读取面。
