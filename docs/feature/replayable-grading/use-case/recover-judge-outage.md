# 从 Judge 故障恢复

## 用户目标

Judge 服务中断使一批 Attempt 没有得到评分。用户希望服务恢复后只补评分，保留已经付费的 Agent 执行。

## 起始状态

- 一批 Attempt 的执行已经完成，部分 Judge 检查为 unavailable。
- Eval 源码与数据没有变化。

## 完整路径

以下为预期结果。

1. 运行 `niceeval exp support --dry`。受影响的位置显示 `regrade`，并写出上次有几项检查没有 Judge 结果。
2. 运行 `niceeval exp support --regrade only`。只有失败的 Judge 检查产生模型调用，其它检查引用原结果。
3. 用 `niceeval show` 确认这些位置有完整 Verdict 或 Score。

## 在同一批对话上更换 Judge 模型

1. 修改 Judge 模型后运行 `niceeval exp support --regrade only`。全部 Judge 检查用新模型求值。使用模拟用户的 Eval 除外：模拟用户也用这个模型，须重新执行，此时保留为缺口。
2. 用 `niceeval compare <旧 Run ID> -- <新 Run ID>` 查看哪些 Attempt 的判定改变。

要衡量同一个 Judge 的波动，使用 `--regrade all`，它不引用旧 Judge 结果。

## 结果

| 情形 | 用户看到什么 |
| --- | --- |
| Judge 仍不可用 | 新判分保存同样的缺口，下次可再次重判，不启动 Agent |
| Agent Judge 上次失败 | `run`，说明它需要原 Sandbox |
| 后续消息取决于 Judge 结果，且 Eval 不封闭 | `run`，给出不封闭的位置 |

## Spec 来源

- [只重新求值 Judge](../architecture.md#只重新求值-judge)
- [参数](../cli.md#参数)
