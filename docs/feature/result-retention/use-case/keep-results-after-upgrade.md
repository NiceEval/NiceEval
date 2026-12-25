# 升级后继续使用旧成绩

## 用户目标

用户升级 NiceEval 后，希望旧成绩仍可查看和比较，输入没变的结果继续有效，不为整批结果重新付费。

## 起始状态

- 项目已有收口的 Run，每个 Run 都有归档。
- 新版本使用不同的结果库格式。
- 没有仍在运行的 Invocation。

## 完整路径

以下为预期结果。

1. 升级依赖后运行 `niceeval show`。命令从归档显示旧成绩与对话，并提示升级。
2. 运行 `niceeval run upgrade --dry`，确认可载入的 Run 数。
3. 运行 `niceeval run upgrade`。旧库保持原样，新库包含归档中的 Run。
4. 运行 `niceeval exp support --dry`。身份相同的位置显示 `reuse`，其它位置列出具体变化。
5. 需要新成绩时运行 `niceeval exp support`，再用 `niceeval compare` 比较升级前后的 Run。

## 结果

旧成绩与新成绩可以在同一条命令中比较。只有身份改变的位置产生费用。

| 情形 | 用户看到什么 |
| --- | --- |
| 新版本改变了执行或判分行为 | 旧成绩仍可看，计划写明 `niceeval:` 下的哪一项改变 |
| 升级后再改判据 | 归档不能重判，该位置需要重跑 |
| 查看旧 Run 的 diff 或命令输出 | 显示归档没有保存 |
| 旧库没有归档 | 升级载入 0 个 Run，旧库不变，用 `exp --dry` 查看需要重跑的位置 |
| 某个归档文件被改动 | 列出该归档，升级不写入任何文件 |
| 升级后又用旧版本运行实验 | 旧版本从 `niceeval.record.4` 起会拒绝写入，并说明项目已由更新的版本使用 |

## Spec 来源

- [`niceeval run upgrade`](../cli.md#niceeval-run-upgrade)
- [载入](../architecture.md#载入)
- [沿用](../architecture.md#沿用)
