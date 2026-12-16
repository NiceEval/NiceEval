# Amp CLI · 用量与成本口径

token 用量来自 `--stream-json-thinking` 输出中 `assistant` 帧的 `message.usage`。每条携带 `usage` 的 `assistant` 消息是一次模型请求，`requests` 按它计数。

原生桶：`input_tokens`、`cache_creation_input_tokens`、`cache_read_input_tokens` 与 `output_tokens` 已经相互独立，直接转发到恒互斥 Usage 的 `inputTokens`、`cacheCreationTokens`、`cacheReadTokens` 与 `outputTokens`，不做扣减。

仅当本轮没有任何 `assistant` 消息携带 `usage`、而终态 `result.usage` 存在时，才回退使用 `result.usage`，防止两处重复相加。整轮无任何 usage 时省略 `Usage`，不垫 0。

Amp 的 `stream-json` 协议不报告 observed USD 成本，`Usage.costUSD` 始终为空，成本只能由 PricingProfile 推算。
