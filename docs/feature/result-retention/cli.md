# 结果保留 —— CLI

## 读取归档

本格式的结果库不存在时，`show`、`compare`、`view` 与 `run list` 改读归档。文本输出的首行说明来源，View 在页面顶部说明；`--json` 不加这一行，来源见 `source.kind: "project-archive"`。
结果库存在时只读结果库。全部组合见[读取优先级](architecture.md#读取优先级)。

有旧库而没有归档时，只读命令拒绝，并说明旧结果只能用写出它的版本查看。

项目没有任何结果库而有归档时，写命令先建立新库并输出 `Loaded <n> runs from .niceeval/archive`。`--json` 把这行写入 stderr。
要从空结果开始，删除整个 `.niceeval/` 目录。

diff、命令输出或 Judge 审计不在归档中。人读输出显示 `not archived`，View 显示“未归档”，`--json` 的状态为 `not-archived`，不使用 `not-recorded`。
单份对话解压后超过 256 MiB 时不归档，写出时给出 `archive-conversation-too-large` 警告，成绩不受影响。

### 归档能显示什么 {#archive-readout}

| 内容 | 显示 |
| --- | --- |
| Verdict、Score、逐项断言的结果与测量值 | 照常显示；断言证据为 `not-archived` |
| 对话 | 在 `show @<locator> execution` 与 View 的对话中显示，Turn 与工具调用可按 ID 打开 |
| 总耗时、token 与费用 | 照常显示；分步耗时与逐次调用用量为 `not-archived` |
| 源文件、diff、artifacts、命令与 diagnostics | `not-archived` |

运行时没有采集对话的 Attempt 仍显示 `not-recorded`，因为缺少对话不是归档造成的。
载入新库的 Run 也按此显示，并在 Run 与 Attempt 上标出来源为归档。

## `niceeval run upgrade`

```sh
niceeval run upgrade [--dry] [--json]
```

命令建立当前格式的结果库，并载入全部归档。它不运行 Agent 或 Judge，不打开、移动或删除旧库。
`--dry` 列出旧库、将建立的文件与可载入的 Run，不写入。当前格式的结果库已经存在时，命令以退出码 0 返回 `already-current`。

目录中有更新格式的库时，无论当前格式的库是否存在，都以 `store-newer` 拒绝。

项目只有旧库时，`exp`、`exp accept` 等写命令拒绝执行，并提示 `run upgrade`。它们的 `--dry` 只读取归档，照常显示计划，不写入。

没有归档的旧库也可以升级，此时载入 0 个 Run：

```text
$ niceeval run upgrade
Created .niceeval/record-4.sqlite
Loaded 0 runs: .niceeval/archive has no archived runs
Results in .niceeval/record.sqlite can only be viewed with the NiceEval version that wrote them.
Next  niceeval exp <experiment> --dry   see what would run again
```

`niceeval.record.3` 及更早的结果库从不写归档，它们的结果不会载入。
载入的 Run 只来自归档。旧库中没有归档的 Run 无法由新版本发现，因此命令始终提示旧库仍保留。

`--json` 输出一个 document，由 `decodeRunDocument` 严格解码。路径相对于项目目录：

```ts
interface RunUpgradeDocument {
  readonly operation: "run.upgrade";
  readonly outcome: "created" | "already-current" | "would-create";
  readonly store: string;
  /** attempts 是该 Run 自己执行的 Attempt 数。 */
  readonly runs: readonly { readonly runId: string; readonly experimentId: string; readonly attempts: number }[];
  readonly olderStores: readonly string[];
}

interface RunUpgradeFailedDocument {
  readonly operation: "run.upgrade";
  readonly outcome: "failed";
  readonly error: {
    readonly code: string;
    readonly message: string;
    /** 只在 code 为 archive-invalid 时出现。 */
    readonly archives?: readonly { readonly runId: string; readonly reason: string; readonly message: string }[];
  };
}
```

| code | 含义与下一步 |
| --- | --- |
| `store-in-use` | 旧库旁有未合并的写入，可能有未完成的运行或未写成的归档。先用写出它的版本完成或恢复运行；确定不需要时，把旧库连同伴随文件移出项目 |
| `store-newer` | 项目已由更新的 NiceEval 使用。改用那个版本；写命令同样以此拒绝 |
| `archive-invalid` | 列出无效归档与原因。恢复这些目录，或把它们移出归档目录后重试。只有对话损坏时，删除该对话文件即可保留成绩。引用的 Run 没有归档时，先用写出旧库的版本执行 `run recover --orphaned` |
| `run-archived` | `run export` 选中的 Run 或它引用的 Run 由归档载入，没有完整证据。按下文用原版本导出 |

以上错误的退出码都是 1，且不改变旧库或归档。参数错误的退出码是 2。只读命令把 `archive-invalid` 作为警告，继续显示其它 Run。

## 导出归档载入的 Run

`run export` 遇到由归档载入的 Run 时零写入，并列出每个 Run 与归档中的 `niceevalVersion`：

```text
error: run-archived
01JZ8Q4M was loaded from the archive and has no full evidence.
Export it with niceeval@0.24.0 from the project copy that still has its original store.
```

`--json` 的错误带 `runs: [{ runId, niceevalVersion }]`。本项目仍有旧库时，消息同时给出它的路径。

## 归档状态

`run list --json` 中每个终态 Run 的 `archive` 字段为 `ready` 或 `pending`，人读输出只在没有写成时标注 `archive pending`。
`show run:<run-id> --json` 不含这个字段。它只交付固定 cutoff 内的结果事实，归档状态是读取时对项目目录的观察。

`archive-pending` 是警告，不改变退出码。修复目录权限或磁盘空间后，下一次写命令自动补写。升级 NiceEval 前应先消除这条警告。
警告指向未收口的来源 Run 时，等它结束，或在它终止后执行警告中的 `run recover <run-id>`，见[未收口的来源](architecture.md#unfinished-origin)。

## 删除 Run 的归档

归档目录不能移除时，`run delete` 以退出码 1 返回 `run-archive-delete-failed`。Run 与归档都没有改变：

```text
error: run-archive-delete-failed
01JZ8Q4M was not deleted because its archive could not be removed:
  .niceeval/archive/01JZ8Q4M: EACCES
Fix the directory permissions, then run: niceeval run delete 01JZ8Q4M
```

`--json` 的错误带 `runId`、`path` 与 `cause`。

Run 已删除而残留文件没有清理完时，命令以退出码 0 发出 `archive-cleanup-pending` 警告，并列出路径。这些文件不会再被载入，但可能含有对话。
修复权限后，下一次写命令自动清理。升级 NiceEval 前应先消除这条警告，之后需要手工删除。

旧库和其它副本不受 `run delete` 影响，仍可能包含该 Run 的内容。

## 归档与版本库

归档位于 `.niceeval/archive/`，默认包含完整对话。项目把 `.niceeval/` 提交进 Git 时，归档会随之进入版本库。
脱敏只移除已登记的敏感值与凭据。对话中的用户数据、内部路径和业务内容会原样保留，提交到公开仓库前需要检查。

不希望提交对话时，在 `.gitignore` 中加入 `.niceeval/archive/*/conversations/`。
缺少对话文件的归档仍然有效：成绩可以读取、比较和沿用，对话显示为 `not-archived`。
