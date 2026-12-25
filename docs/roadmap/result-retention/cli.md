# 结果保留 —— CLI

## 读取归档

`show`、`compare`、`view` 与 `run list` 发现结果库格式不符时，改读 `.niceeval/archive/`。命令首行说明来源和写出旧库的版本。
结果库格式相符时只读结果库，不合并归档，避免同一个 Run 出现两次。

归档没有保存的证据显示名称、大小与所在旧库，不显示为空结果。`--json` 使用以下状态：

```ts
interface ArchivedEvidence {
  readonly state: "not-archived";
  readonly family: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly writtenBy: string;
}
```

## `niceeval run upgrade`

```sh
niceeval run upgrade [--dry] [--json]
```

命令把旧结果库改名保留，创建当前格式的结果库，并载入全部有效归档。它不运行 Agent 或 Judge，也不删除文件。
`--dry` 列出将移动的文件、可载入的 Run，以及没有归档的风险，不写入。

`exp`、`accept` 等写命令遇到旧格式时拒绝执行，并提示这条命令。它们不自动移动用户文件。
结果库已经是当前格式时，命令以退出码 0 返回 `already-current`。

| 错误 | 含义与下一步 |
| --- | --- |
| `store-in-use` | 旧库带有未合并的写入。先用原版本完成或恢复运行 |
| `archive-missing` | 旧库没有归档。用原版本查看结果；要重新运行，先把旧库移出项目 |
| `archive-invalid` | 列出损坏的 Run 与文件。其它 Run 仍可读取；升级前需恢复或移走该目录 |
| `upgrade-target-exists` | 保留旧库的文件名已被占用，命令不覆盖它 |

以上错误的退出码都是 1，且不改变任何文件。参数错误的退出码是 2。

## 归档状态

`niceeval run list` 在归档没有写成时标注 `archive pending`。下一次写命令自动补写。
`niceeval run show <run-id> --json` 的 `archive` 字段为 `ready`、`pending` 或 `invalid`。
