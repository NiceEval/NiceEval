# 可重评分 Eval

作者改一条判据、换一个 Judge 模型，或者上次 Judge 不可用时，NiceEval 只重新判分，不重新运行被测 Agent。
旧判定始终保留。不能证明重判结果正确的 Attempt 必须重跑，计划会写明原因。

## 上手

以下为预期输出。先改 `evals/refund.eval.ts` 中的一条判据，再预览：

```text
$ niceeval exp support --dry
support  20 planned attempts
  reuse    12
  regrade   6   no Agent run, up to 4 Judge calls
  run       2

Regrade
  refund   5 attempts   source:evals/refund.eval.ts changed
  tone     1 attempt    2 checks had no Judge result last time
Run
  seed     1 attempt    message 2 differs from the recorded conversation
  clock    1 attempt    evals/clock.eval.ts:14 reads the current time
```

去掉 `--dry` 后，6 个 Attempt 得到新的判分，2 个 Attempt 重新运行 Agent。作者不需要改写 Eval，也不需要声明哪些部分是判分。

## 怎样工作

每个 Attempt 分成两份不可变事实：

- **执行**：发给 Agent 的消息、Agent 的回复、Sandbox 操作及其结果。它由执行身份标识。
- **判分**：全部 Assertion、Judge 结果、Verdict 或 Score。它由判分身份标识，一次执行可以有多份判分。

执行时，`t` 上的每次交互连同结果写入[交互记录](architecture.md#execution-source)。
重判以当前源码再次运行 `test(t)`，由交互记录回答每一次交互。Agent 与 Sandbox 都不启动。

当前源码要求的交互与记录不一致时，记录不能代表这份源码的执行，该 Attempt 必须重跑。

## 哪些改动只需重判

| 改动 | 处理 |
| --- | --- |
| 判据、阈值、分值、rubric、Judge 标准答案 | 重判 |
| 对已有回复、工具调用、命令输出或工作区变化新增检查 | 重判 |
| Judge 模型、Provider 或 Judge 行为 | 只重新求值 Judge |
| 上次 Judge 不可用或出错 | 只重新求值失败的 Judge |
| 消息、附件、模拟用户、Agent、模型、flags、Sandbox 或 Fixture | 重跑 |
| 隐藏测试文件、测试命令或它们的次序 | 重跑 |
| 读取上次没有读过的 Sandbox 文件 | 重跑 |
| Agent Judge 的定义或模型 | 重跑，它需要原 Sandbox |

即使改动属于重判，Eval 读取时间、随机数、网络或本地文件时也必须重跑。
完整规则见[能否重放](architecture.md#能否重放)。

## 范围

本方向不恢复 Sandbox，也不保存工作区快照。它不把旧判分改写成新判分，也不让作者声明“这段代码可以重放”。
绑定 State 的位置沿用[现有规则](../../feature/state/architecture.md#结果携带)，每次真实执行。

结果的长期保存与库表由[结果保留](../result-retention/README.md)拥有。

## 入口

- [CLI](cli.md)：计划、参数、原因与读取。
- [Architecture](architecture.md)：两种身份、交互记录、安全条件与发布。
- [用户路径](use-case/README.md)：修改判据、从 Judge 故障恢复。
