# 结果保留 —— CLI

## 读取归档

`show`、`compare`、`view` 与 `run list` 发现结果库格式不符时改读归档，命令首行说明来源。
结果库格式相符时只读结果库，见[读取优先级](architecture.md#读取优先级)。

结果库不存在而归档存在时，写命令先建立新库并输出 `Loaded <n> runs from .niceeval/archive`。`--json` 把这行写入 stderr。
要从空结果开始，删除整个 `.niceeval/` 目录。

diff、命令输出或 Judge 审计不在归档中。人读输出显示 `not kept in the archive`，`--json` 的状态为 `not-archived`，不使用 `not-recorded`。
单份对话解压后超过 256 MiB 时不归档，写出时给出 `archive-conversation-too-large` 警告，成绩不受影响。

## `niceeval run upgrade`

```sh
niceeval run upgrade [--dry] [--json]
```

命令把格式不符的结果库改名保留，创建当前格式的结果库，并载入全部归档。它不运行 Agent 或 Judge。它只删除一种文件：已经由 `run delete` 删除的 Run 残留的归档。
实际升级会多等待 6 秒，防止仍在等待旧库的进程写坏新库，见[升级步骤](architecture.md#run-upgrade)。
`--dry` 列出将改名的文件、可载入的 Run 与将清理的残留归档，不写入。结果库已经是当前格式时，命令以退出码 0 返回 `already-current`。

`exp`、`exp accept` 等写命令遇到格式不符的结果库时拒绝执行，不自动移动用户文件。有归档时提示 `run upgrade`，没有归档时提示重新运行。
`niceeval.record.3` 及更早的结果库从不写归档。即使归档目录中有来自其它项目副本的 Run，`run upgrade` 也以 `archive-missing` 拒绝它们。

| code | 含义与下一步 |
| --- | --- |
| `store-in-use` | 另一个进程仍打开旧库，先结束它；或旧库带有未合并的写入，先用写出它的版本完成或恢复运行。消息说明是哪一种 |
| `upgrade-link-unsupported` | 文件系统不支持硬链接。把项目移到支持硬链接的文件系统后升级 |
| `archive-missing` | 旧库没有归档，不能升级。把旧库移出项目后重新运行 |
| `store-newer` | 结果库由更新的格式写出。升级 NiceEval，不能用旧版本替换它 |
| `archive-invalid` | 列出无效归档与原因。恢复这些目录，或把它们移出归档目录后重试。只有对话损坏时，删除该对话文件即可保留成绩 |
| `upgrade-target-exists` | 保留旧库的文件名已被占用，命令不覆盖它 |
| `run-archive-delete-failed` | 已删除 Run 的归档清理失败。修复目录权限后重试 |
| `store-unreadable` | 旧库损坏，不能读取删除标记。恢复旧库文件后重试 |
| `run-archived` | `run export` 选中的 Run 或它引用的 Run 由归档载入，没有完整证据。按下文用原版本导出 |

以上错误的退出码都是 1，且不改变旧库的内容；`run-archive-delete-failed` 之前可能已经清理了部分残留归档。参数错误的退出码是 2。只读命令把 `archive-invalid` 作为警告，继续显示其它 Run。

## 导出归档载入的 Run

`run export` 遇到由归档载入的 Run 时零写入，并列出每个 Run 与归档中的 `niceevalVersion`：

```text
error: run-archived
01JZ8Q4M was loaded from the archive and has no full evidence.
Export it with niceeval@0.24.0 from the project copy that still has its original store.
```

`--json` 的错误带 `runs: [{ runId, niceevalVersion }]`。本项目有升级时改名保留的旧库时，消息同时给出它的路径。

## 归档状态

`run list --json` 中每个终态 Run 的 `archive` 字段为 `ready` 或 `pending`，人读输出只在没有写成时标注 `archive pending`。
`show run:<run-id> --json` 不含这个字段。它只交付固定 cutoff 内的结果事实，归档状态是读取时对项目目录的观察。

`archive-pending` 是警告，不改变退出码。修复目录权限或磁盘空间后，下一次写命令自动补写。升级 NiceEval 前应先消除这条警告。

## 删除 Run 的归档

`run delete` 已提交而归档目录删不掉时，命令以退出码 1 返回 `run-archive-delete-failed`：

```text
error: run-archive-delete-failed
01JZ8Q4M was deleted from the result store, but its archive could not be removed:
  .niceeval/archive/01JZ8Q4M: EACCES
Fix the directory permissions, then run: niceeval run delete 01JZ8Q4M
If record.sqlite is moved or deleted before that, this run will be loaded again.
```

`--json` 的错误带 `runId`、`path` 与 `cause`。再次执行只清理归档，成功时退出码为 0。
由 `run upgrade` 改名保留的旧库和其它副本不受 `run delete` 影响，仍可能包含该 Run 的内容。

## 归档与版本库

归档位于 `.niceeval/archive/`，默认包含完整对话。项目把 `.niceeval/` 提交进 Git 时，归档会随之进入版本库。
脱敏只移除已登记的敏感值与凭据。对话中的用户数据、内部路径和业务内容会原样保留，提交到公开仓库前需要检查。

不希望提交对话时，在 `.gitignore` 中加入 `.niceeval/archive/*/conversations/`。
缺少对话文件的归档仍然有效：成绩可以读取、比较和沿用，对话显示为 `not-archived`。
