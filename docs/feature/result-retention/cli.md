# 结果保留 —— CLI

归档不增加命令或参数。

## 结果库格式不符

读写命令都在建立 reader 或 writer 之前核对格式。格式不符时退出码为 1，不修改任何文件，也不改读归档。
消息依次说明旧库路径、可载入的归档 Run 数，以及移走旧库的命令。目标文件名包含旧格式号，`mv -n` 不覆盖已有文件。

| 情形 | 下一步 |
| --- | --- |
| 有归档 | 移走旧库后重新执行原命令，旧成绩由归档载入 |
| 没有归档 | 移走旧库后重新运行实验 |
| 旧库带有非空 WAL 或 journal | 先用写出它的版本完成或恢复运行，再移走旧库 |

命令不自动移动或删除旧库。旧库移走后，如果原位置仍残留非空 WAL 或 journal，建立新库时同样拒绝。

## 载入归档

结果库不存在而归档存在时，命令先输出 `Loaded <n> runs from .niceeval/archive`。`--json` 把这行写入 stderr。
要从空结果开始，删除整个 `.niceeval/` 目录。

| code | 含义与下一步 |
| --- | --- |
| `archive-invalid` | 列出无效文件与原因。恢复这些文件，或把它们移出归档目录后重试 |
| `archive-pending` | 警告。Run 已正常收口，但归档没有写成；下一次写命令自动补写 |
| `run-archived` | `run export` 选中了由归档载入的 Run。改用写出它的版本导出旧库 |

`archive-invalid` 使写命令以退出码 1 结束且零写入。只读命令把它作为警告，继续显示其它 Run。

## 缺少的证据

读取归档 Run 的对话、diff、命令或 Judge 审计时，人读输出显示 `not kept in the archive`，并给出写出它的 NiceEval 版本。
`--json` 对应的状态为 `not-archived`，不使用 `not-recorded`。
