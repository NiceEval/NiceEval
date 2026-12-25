# 可重评分 Eval —— CLI

重判不增加顶层命令。`niceeval exp` 自动选择沿用、重判或重跑。

## 参数

```sh
niceeval exp <experiment-selector> [<eval-prefix>...] [--regrade auto|only|all] [--dry] [--json]
```

| 写法 | 可沿用的位置 | 可重判的位置 | 必须重跑的位置 |
| --- | --- | --- | --- |
| `--regrade auto`，默认 | 沿用 | 重判 | 运行 Agent |
| `--regrade only` | 沿用 | 重判 | 保留为缺口 |
| `--regrade all` | 重新求值全部 Judge | 重判，且不引用旧 Judge 结果 | 保留为缺口 |

`only` 与 `all` 保证不启动 Agent 和 Sandbox，留下的缺口在新 Run 中记为 `execution-not-requested`。重判的 Judge 费用计入 `--budget`，见[调度](architecture.md#调度)。它们与 `--rerun` 互斥，同时传入时以退出码 2 拒绝。
`--rerun failed` 与 `--rerun all` 仍表示重新运行 Agent。

重放得出不一致时，`auto` 在同一 Invocation 中改为运行 Agent，仍受预算约束；另外两种写法把该位置保留为缺口。

## 预览

`--dry` 对源码封闭的 Eval 执行重放，不调用 Judge、Agent 或 Sandbox，也不写入结果。
人读输出先列出本次重判的 Judge 调用总数上限，再列出各位置。`--json` 的计划摘要用 `regradeJudgeCalls` 表示同一总数：

```ts
interface RegradeJudgeCalls {
  /** 任一 Judge 没有调用上限时为 null。 */
  readonly atMost: number | null;
  /** 没有调用上限的断言，按 Eval 分组；ordinal 是断言在判分中的登记次序，从 0 开始；criterion 是判据种类。 */
  readonly unbounded: readonly {
    readonly evalId: string;
    readonly assertions: readonly { readonly ordinal: number; readonly label?: string; readonly criterion: string }[];
  }[];
}
```

`atMost` 为 `null` 时，人读输出写“没有上限”，并列出同样的 Eval 与断言。断言有 label 时写 label，没有时写判据种类与序号。
后续消息取决于尚未求值的 Judge 时，该行显示 `may need a run`。

`--dry --json` 的每个位置增加以下字段：

```ts
type PlannedAction =
  | { readonly state: "reuse" }
  | {
      readonly state: "regrade";
      readonly method: "replay" | "judge-only";
      readonly judgeCalls: { readonly atMost: number | null };
      readonly mayNeedRun: boolean;
      readonly deltas: readonly IdentityDelta[];
    }
  | { readonly state: "execute"; readonly regradeBlocked?: RegradeBlocked };

/** 位置的 `action`；`regradeBlocks` 列出全部原因，`regradeBlocked` 是第一项。 */
interface PlannedSlot {
  readonly action: PlannedAction;
  readonly regradeBlocks?: readonly RegradeBlocked[];
}

interface RegradeBlocked {
  readonly code: RegradeBlockedCode;
  readonly summary: string;
  readonly source?: { readonly path: string; readonly line: number };
}
```

`IdentityDelta` 使用[现有差异结构](../experiments/architecture/cache.md#差异说明)。
执行身份本身不同时没有 `regradeBlocked`，原因由差异说明给出。

## 不能重判的原因

| code | 人读说明 |
| --- | --- |
| `interaction-changed` | 第几条消息、命令或上传与记录不同 |
| `interaction-missing` | 当前 Eval 少做了哪一次交互 |
| `interaction-unrecorded` | 当前 Eval 需要哪一次没有记录的消息、命令或读取 |
| `interaction-overlapped` | 哪两次交互同时进行，或哪次读取没有确定的结果 |
| `agent-judges-overlapped` | 哪两个 Agent Judge 同时进行 |
| `interaction-not-replayable` | 使用了哪个后台命令、下载、输出回调或外部信号 |
| `source-not-closed` | 哪个文件的哪一行读取时间、网络、文件或外部 package，以及建议的写法 |
| `state-shared-with-agent` | 哪个模块同时被 Agent 使用，或 Eval 使用了业务对象，以及建议的写法 |
| `recording-incomplete` | 哪项记录经过脱敏、采集失败、没有保存，哪个交互错误被 Eval 捕获，或执行时使用了其它版本的采集或源码检查 |
| `sandbox-required` | 哪个 Agent Judge 需要原 Sandbox |
| `replay-failed` | `test(t)` 在重放中抛出的错误 |

人读输出每组只写第一处不一致，并给出位置。全部差异保留在 `--json` 中。

## 读取多份判分

Attempt locator 后加判分 ID 指向一份确定的判分，例如 `@1K1P0VJAPVJ12/7F3K2M`。
判分 ID 是六个大写 Crockford 字符，在同一 Attempt 内唯一。

```sh
niceeval show @1K1P0VJAPVJ12
niceeval show @1K1P0VJAPVJ12/7F3K2M
```

只写 Attempt locator 时显示执行时的判分，并列出其它判分。结果表与 `Next` 对重判结果始终给出带判分 ID 的 locator。
重判结果标注 `regraded`，详情同时显示原 Verdict、新 Verdict 与变化的 Assertion。

`compare` 使用两侧 Run 各自绑定的判分。同一 Attempt 出现在两侧时标为同一次执行，它的差异只说明判据变化。

## 退出码

重判得到的 Verdict 按现有 `exp` 规则决定退出码。`--regrade only` 或 `all` 留下缺口时，退出码与预算耗尽留下缺口时相同。
