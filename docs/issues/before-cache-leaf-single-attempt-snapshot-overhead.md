# 单次 Attempt 的叶节点准备强制发布远端快照导致冷启动耗时倒挂

## Observation

在 Instabox 上首次运行一批 `attempts: 1` 的评估时，公共前缀在 `remove-init-examples` 发布快照后分叉到每道题各自的 Eval 专属准备（例如仅耗时 3 秒的 `uploadDirectory` fixture）。即使该叶节点仅被单个 Attempt 消费且无子分支，当前仍会新建一台 staging 实例（约 27 秒）、执行 3 秒上传、再发布一份 28 GiB 叶节点快照（约 34 秒），随后再从该快照创建真正的 Attempt 实例（约 14 秒），合计约 78 秒；而从公共快照直接起 Attempt 实例并上传 fixture 仅需约 17 秒。

## Expected

对于冷启动且仅服务单个 Attempt、无共享下游分支的轻量叶节点准备，提供避免冗余快照发布的机制或直接复用已准备好的 staging 实例进入 Attempt，同时保留多 Attempt 或跨 Run 复用所需的共享前缀缓存语义。

## Impact

在新增或修改多道 `attempts: 1` 的 Eval 题目时，每道题冷启动额外增加约 60 秒墙钟时间，并在云 Provider 中生成大量仅被消费一次的 28 GiB 叶快照。

## Reproduction

1. 在全新 Instabox 账号下运行包含多道独立 `fixture` 上传步骤、`attempts: 1` 的 Experiment（`niceeval exp <experiment> --no-pause --json`）。
2. 观察公共前缀发布后的叶节点 `prepare` 事件中 `staging`、`action` 与 `publish` 耗时，再对照随后的 `sandbox.create` 耗时。

## Provenance

- NiceEval checkout: `main` (`5c473ee0d`)
- 下游复现：`NiceEval-Eval` (`harness/local-tarball`，Run `237f8e3c-ad77-4762-bddc-07464199aba2`，`harness/authoring/tool-guard` 叶节点实测 `staging 26.8s + fixture 3.1s + agent-install 1.7s + publish 33.9s + sandbox.create 14s`)
- 建议标签：`type:enhancement`, `area:sandbox`, `status:needs-triage`
