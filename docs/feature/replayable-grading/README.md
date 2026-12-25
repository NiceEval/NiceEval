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

执行时，`t` 上的每次交互连同结果写入[交互记录](architecture.md#interaction-log)。
重判以当前源码再次运行 `test(t)`，由交互记录回答每一次交互。Agent 与 Sandbox 都不启动。

当前源码要求的交互与记录不一致时，记录不能代表这份源码的执行，该 Attempt 必须重跑。

## 哪些改动只需重判

| 改动 | 处理 |
| --- | --- |
| 判据、阈值、分值、rubric、Judge 标准答案 | 重判 |
| 对已有回复、工具调用、命令输出或工作区变化新增检查 | 重判 |
| Judge 模型、Provider 或 Judge 行为 | 只重新求值 Judge；Eval 使用模拟用户时，改模型或 Provider 须重跑 |
| 上次 Judge 不可用或出错 | 只重新求值失败的 Judge |
| 消息、附件、模拟用户、Agent、模型、flags、Sandbox 或 Fixture | 重跑 |
| 隐藏测试文件、测试命令或它们的次序 | 重跑 |
| 读取上次没有读过的 Sandbox 文件 | 重跑 |
| Agent Judge 的定义或模型 | 重跑，它需要原 Sandbox |

即使改动属于重判，Eval 读取时间、随机数、网络或本地文件时也必须重跑。
完整规则见[能否重放](architecture.md#能否重放)。

## 范围

重判不恢复 Sandbox，也不保存工作区快照。它不把旧判分改写成新判分，也不让作者声明“这段代码可以重放”。
绑定 State 的位置沿用[现有规则](../state/architecture.md#结果携带)，每次真实执行。

结果的长期保存与库表由[结果保留](../result-retention/README.md)拥有。

## 性质

### 重判等于重跑判分 {#regrade-equivalence}

观察重判所得 Verdict、Score 与逐项断言。对同一次执行，它们与当前源码在原执行现场直接判分的结果相同；不能保证相同时不发布判分。
动作包括生成任意轮次、命令与断言，修改判据、消息、上传内容或次序，并加入时间、随机数以及与 Agent 共享的模块状态。
前提是原执行没有受到同进程其它 Eval 的影响，见[已知限制](architecture.md#重放)。

### 重放还原原判分 {#replay-identity}

观察重放所得的断言列表、逐项结果、测得值、分值、Verdict 与 Score。源码、数据与 Judge 都未变，且原执行没有受到同进程其它 Eval 影响时，它们与原执行逐项相同，次序也相同。
动作包括生成任意轮次、失败 Turn、命令、断言停止与 Judge 结果，再对同一次执行重放。生成的 Eval 之间不共享可变模块状态，因为那会改变原判分，见[已知限制](architecture.md#重放)。

### 重判不启动 Agent {#regrade-no-agent}

观察 Agent、Sandbox 与 Judge 的调用次数。标为 `regrade` 的位置不启动 Agent 或 Sandbox，只产生必要的 Judge 调用。
动作包括改判据、改阈值、换 Judge 模型、使 Judge 失败后恢复，并组合 `--regrade` 的三种写法与 `--budget`。

### 旧判分不变 {#grading-immutable}

观察旧 Run 与旧判分的公开读取。任何次数的重判、中断或并发重判之后，它们的内容不变，新判分要么完整可读，要么不存在。
动作包括连续重判、在发布前后终止进程，以及删除被引用的 Run。

### 身份分类 {#identity-classification}

观察 `--dry --json` 的动作与差异。影响执行的输入变化时必为 `execute`；只影响判分的输入变化时为 `regrade`，或带原因的 `execute`；两者都不会显示为 `reuse`。
动作包括逐项改变 Eval、Experiment、Sandbox 与 Judge 的公开字段。

## 入口

- [CLI](cli.md)：计划、参数、原因与读取。
- [Architecture](architecture.md)：两种身份、交互记录、安全条件与发布。
- [用户路径](use-case/README.md)：修改判据、从 Judge 故障恢复。
