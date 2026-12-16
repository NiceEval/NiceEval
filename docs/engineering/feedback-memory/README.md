# Feedback 与 Memory

Research、Memory 和本地 Issue 使用 Concord 当前文档模型。Issue 的字段、关系与关闭按 `concord --skill feedback`，Memory 按 `concord --skill memory`；精确参数以各命令 `--help` 为准。

## Feedback

本地观察的唯一 owner 是 `docs/issues/<id>.md`，`concord issue` 与 Concord 页面读取同一批文件。旧 `feedback/<id>/README.md` 已通过一次性移动迁出，不保留第二份 owner。`source` 仅保存实际 GitHub／Linear 远端 provenance 快照。

关闭用 `concord issue close <id> --reason <text>`。新公开工作项由 Issue 流程处理；本地创建、关闭或同步都不授权远端写入。

### 从问题观察到回归

先用公开结果确认被违反的 Feature 性质。按 [Bug 修复](../testing/README.md#bug-修复)缩减操作序列，将反例保存到性质的 examples 或 spec 的 regressions，再修根因。Issue 记观察和修复结果，Memory 只保留可复用的根因或裁决。

### 远端接入

在消费仓库配置 GitHub 读取范围：

```sh
concord feedback connection add --id niceeval-github --provider github --owner NiceEval --repo NiceEval --credential-env GITHUB_TOKEN
```

凭据只引用进程变量名。`concord feedback sync --connection niceeval-github` 显式读取远端。同步不是发布 GitHub Issue，历史 dev／dogfood 也不会被伪造为远端 Issue。

## Memory

用 `concord memory search <query>` 检索，按 ID 用 `concord memory show <id>` 回读。用 `nmem m add --space-id default -l concord-niceeval --stdin` 写入脱敏后的经验。仓内 `memory/` 仅保留历史引用。在记录中注明对应的 Spec 路径。命中分段时，按段首的原文 ID 回读完整记录。Issue 关联使用原文的 `nmem:default:<id>`。

## 检查

运行 `concord check` 检查结构和关系。性质是否通过以实际运行结果为准。

## 迁移审计

本次收据位于 `docs/migrations/concord-documents-20260914.json`，逐条保存原路径、目标路径、源 metadata 和正文摘要。它不是 runtime registry。历史 `feedback/migration-receipt.json` 与 `feedback/schema-v2-migration-receipt.json` 保持原 Git 时点语义，不改写为当前验证证明。
