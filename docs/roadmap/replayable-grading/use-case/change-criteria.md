# 修改判据后只重判

## 用户目标

作者发现一条判据写错，希望改正后得到新成绩，不为相同的 Agent 执行再次付费。

## 起始状态

- `support` 已有完整结果，每个 Attempt 都带交互记录。
- `evals/refund.eval.ts` 发送两轮消息，运行一次隐藏测试，再检查回复与测试输出。

## 完整路径

以下为预期结果。

1. 把 `includes("30")` 改为 `includes("refund")`，消息与测试命令不变。
2. 运行 `niceeval exp support --dry`。`refund` 显示为 `regrade`，差异列出改动的文件，Judge 调用数为 0。
3. 运行 `niceeval exp support --regrade only`。命令不启动 Agent 或 Sandbox，发布一个新 Run。
4. 用 `niceeval show` 查看成绩。`refund` 标注 `regraded`，locator 带判分 ID。
5. 用 `niceeval show run:<旧 Run ID>` 查看旧 Run，原 Verdict 不变。

## 结果

新成绩来自同一次执行，旧判定仍可读取和比较。

| 改动 | 预览显示什么 |
| --- | --- |
| 同时改了第二条消息 | `run`，第二条消息与记录不同 |
| 改了隐藏测试文件 | `run`，上传内容与记录不同 |
| 新断言读取上次没有读过的文件 | `run`，列出缺少的读取 |
| 新判据使 `require` 在第二轮前停止 | `run`，第二轮消息没有发送 |
| 判据使用当前时间 | `run`，列出文件与行号 |

## Spec 来源

- [哪些改动只需重判](../README.md#哪些改动只需重判)
- [不能重判的原因](../cli.md#不能重判的原因)
