# 网关响应缺少 cached_tokens 细分桶时 Judge 费用估算区间过宽且标记为 Incomplete

## Observation

通过 OpenAI 兼容网关运行 Judge 与 Agent Judge 时，网关响应包含 `usage.prompt_tokens`、`usage.completion_tokens` 与 `usage.total_tokens`，但不包含 `cached_tokens` 细分字段。此时 `niceeval show @<locator> usage` 将全部 Judge 调用标记为 `Cost coverage: Incomplete (Sealed prices lack required token buckets)`，并给出跨度接近 10 倍的估算区间（例如单次 Attempt 的 Judge 估算区间为 `USD 0.1320548–1.10009`）。

## Expected

当上游响应仅提供 `prompt_tokens` 与 `completion_tokens` 而不提供缓存细分桶时，终端与报告仍能给出明确且便于评估预算的参考费用读数，同时清晰区分“未上报缓存命中”与“完全无法估价”。

## Impact

使用不返回 `prompt_tokens_details` 的中转网关或自托管模型端点时，所有 Experiment 的费用摘要都会长期显示 `Incomplete`，且上下界差距过大，难以用于成本对比与预算控制。

## Reproduction

1. 在 `niceeval.config.ts` 中将 `judgeProvider` 指向仅返回 `prompt_tokens` 与 `completion_tokens` 的 OpenAI 兼容网关。
2. 运行包含 `judge()` 或 `defineJudgeAgent()` 的评估。
3. 运行 `niceeval show @<locator> usage`，观察 `Judge usage` 与 `Estimated cost range`。

## Provenance

- NiceEval checkout: `main` (`5c473ee0d`)
- 下游复现：`NiceEval-Eval` (`harness/local-tarball`，Run `237f8e3c-ad77-4762-bddc-07464199aba2`，15/15 次 Judge 调用均出现相同现象)
- 建议标签：`type:enhancement`, `area:usage`, `status:needs-triage`
