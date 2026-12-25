# 结果保留 —— CLI

## 读取归档

`show`、`compare`、`view` 与 `run list` 发现结果库格式不符时改读归档，命令首行说明来源。
结果库格式相符时只读结果库，见[读取优先级](architecture.md#读取优先级)。

结果库不存在而归档存在时，写命令先建立新库并输出 `Loaded <n> runs from .niceeval/archive`。`--json` 把这行写入 stderr。
要从空结果开始，删除整个 `.niceeval/` 目录。

diff、命令输出或 Judge 审计不在归档中。人读输出显示 `not kept in the archive`，`--json` 的状态为 `not-archived`，不使用 `not-recorded`。

## `niceeval run upgrade`

```sh
niceeval run upgrade [--dry] [--json]
```

命令把格式不符的结果库改名保留，创建当前格式的结果库，并载入全部归档。它不运行 Agent 或 Judge，也不删除文件。
`--dry` 列出将改名的文件与可载入的 Run，不写入。结果库已经是当前格式时，命令以退出码 0 返回 `already-current`。

`exp`、`accept` 等写命令遇到格式不符的结果库时拒绝执行，不自动移动用户文件。有归档时提示 `run upgrade`，没有归档时提示重新运行。

| code | 含义与下一步 |
| --- | --- |
| `store-in-use` | 旧库带有未合并的写入。先用写出它的版本完成或恢复运行 |
| `archive-missing` | 旧库没有归档，不能升级。把旧库移出项目后重新运行 |
| `archive-invalid` | 列出无效归档与原因。恢复这些目录，或把它们移出归档目录后重试 |
| `upgrade-target-exists` | 保留旧库的文件名已被占用，命令不覆盖它 |
| `run-archived` | `run export` 选中了由归档载入的 Run，它没有完整证据 |

以上错误的退出码都是 1，且不改变任何文件。参数错误的退出码是 2。只读命令把 `archive-invalid` 作为警告，继续显示其它 Run。

## 归档状态

`niceeval run show <run-id> --json` 的 `archive` 字段为 `ready` 或 `pending`。`run list` 在归档没有写成时标注 `archive pending`。
`archive-pending` 是警告，不改变退出码。修复目录权限或磁盘空间后，下一次写命令自动补写。升级 NiceEval 前应先消除这条警告。

## 归档与版本库

归档位于 `.niceeval/archive/`，默认包含完整对话。项目把 `.niceeval/` 提交进 Git 时，归档会随之进入版本库。
脱敏只移除已登记的敏感值与凭据。对话中的用户数据、内部路径和业务内容会原样保留，提交到公开仓库前需要检查。

不希望提交对话时，在 `.gitignore` 中加入 `.niceeval/archive/*/conversations/`。
缺少对话文件的归档仍然有效：成绩可以读取、比较和沿用，对话显示为 `not-archived`。
