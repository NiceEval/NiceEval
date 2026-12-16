# Codex Adapter 未记录物理调用明细导致 show usage 缺失模型归因与应用费用

## Observation

在 Instabox 上运行 `codexAgent()` 评估后，通过 `niceeval show @<locator> usage` 查看用量时，Turn 级总量（`input`、`output`、`cache-read`、`requests`）已完整采集，但以下三项全部不可用：

- `Actual model usage`: `unavailable (physical call identity not recorded)`
- `Cache read rate (Total)`: `Unavailable (Adapter physical call ledger required)`
- `Provider costs / Application cost`: `unavailable`，并在 `Known subtotal` 标为 `Cost coverage: Incomplete (Missing sources: application)`

## Expected

`codexAgent()` 能够记录物理调用明细与实际模型标识，使 `niceeval show usage` 能够展示按模型分组的调用量、总缓存读取率与可估算的应用侧费用。

## Impact

使用 `codexAgent()` 运行实验时，`niceeval show` 与 `niceeval view` 无法核对实际命中的模型分布，也无法给出完整的应用侧估算费用。

## Reproduction

1. 在下游仓库配置 `codexAgent()` 与 Instabox Provider，运行任意单题 `niceeval exp <experiment> <eval>`。
2. 运行 `niceeval show @<locator> usage` 或 `niceeval show exp:<experiment>`，查看 `Models and usage` 区块。

## Provenance

- NiceEval checkout: `main` (`5c473ee0d`)
- 下游复现：`NiceEval-Eval` (`harness/local-tarball`，Run `237f8e3c-ad77-4762-bddc-07464199aba2`，Attempts `@1G46KR5CED8J8`、`@190J4T22VX26J`、`@1W87ZFZDFR613`、`@1CSEP0GR18N1Y`)
- 建议标签：`type:enhancement`, `area:adapters`, `status:needs-triage`
