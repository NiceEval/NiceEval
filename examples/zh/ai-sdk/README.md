# AI SDK Web Agent Example（自写 adapter）

这个例子演示一个用 AI SDK tool loop 实现的【普通 AI 助手】web agent，如何通过 `defineAgent` **自己写一个 adapter** 接进 niceeval：发消息、调用工具（查天气 / 算数 / 搜索）、理解图片，都用同一套 eval surface 评测。

两个 AI SDK 示例的分工：本目录演示**怎么写自己的 adapter**（HTTP remote adapter、事件流映射、双可观测，AI SDK v6）；接 AI SDK v7 应用的推荐路数是内置 `uiMessageStreamAgent` 无侵入 HTTP 接入（事件从协议帧直构），见 [`examples/zh/tier1/ai-sdk-v7`](../tier1/ai-sdk-v7/)（tool approval HITL + 多模型对比 + trace 瀑布图）。

结构：

- `src/`：被测 web agent。`server.ts` 暴露 `POST /api/turn`（eval adapter 用）和 `POST /api/chat`（React 前端用），`assistant.ts` 里有 `get_weather`、`calculate`、`web_search` 三个工具，并支持图片理解（消息里带图片 URL 时走多模态视觉）。
- `langfuse/`：被测应用自己的 Langfuse self-host 配置（app 的【第一路】可观测）。
- `adapter/adapter.ts`：niceeval adapter，工厂函数 `webAgent({ baseUrl })`。`baseUrl`（被测 web agent 跑在哪）由调用方传入——每个 `experiments/*/*.ts` 文件自己实例化 `webAgent({ baseUrl: ... })`；adapter 自己不写死、不读 env,`niceeval.config.ts` 只放 judge/超时/并发这些全局配置,不管连接参数。它把响应按同一 workspace 共享的 `AgentResponse` 契约（`src/protocol.ts`）读、映射成标准 `StreamEvent[]`。
- `evals/`：覆盖天气工具调用、图片理解、多轮纯文本、多轮图片上下文的会话型 eval。
- `experiments/compare-models/`：一个实验组，每个文件钉一个 model（`deepseek-v4-pro.ts` / `gpt-5.4.ts`）跨模型对比。
- `experiments/compare-models-prod/`：另一个实验组，钉的是 `gpt-4o.ts` / `gpt-4o-mini.ts`。

## 双可观测（dual observability）

被测 app 自带 Langfuse（第一路）。adapter 声明 `capabilities.tracing` 后，niceeval 会为每次运行起一个本机 OTLP 接收器，把 endpoint 经 `ctx.telemetry` 交给 adapter；adapter 随每轮请求把它带给 web agent（请求体 `otelEndpoint`）。web agent 于是把这一轮的 turn / model / tool span 也按 OTLP/JSON 发回 niceeval（第二路）——`npx niceeval view` 里直接出瀑布图，和 Langfuse 互不影响。

每轮真实调用都会发，带上 model span 和 token 用量。

这个目录是一个**独立的 npm 项目**（自带 `package.json`），不属于本仓库的 pnpm workspace；开发期 `niceeval` 依赖通过 `file:`/`link:` 指向仓库根目录的源码（方便边改框架边验证），单独抽出去用时换成发布版 `niceeval` 依赖即可。被测 web agent 的源码在 `src/`（无单独 package.json，就是本项目的源码）。

## 启动被测 agent

先装依赖、启动 web agent：

```sh
cd examples/zh/ai-sdk
pnpm install
cp .env.example .env   # 填入真实 OPENAI_API_KEY(或改用 DeepSeek 等 OpenAI 兼容网关)
pnpm dev                # 并发起 src/server.ts(API,默认 5188 端口)与 vite 前端
```

需要真实模型 key 才能跑起来，没有 mock 模式；`dev:server` 用 `node --env-file .env` 读环境变量，所以 `.env` 必须存在。

如果要看应用自己的 Langfuse trace：

```sh
cd examples/zh/ai-sdk/langfuse
cp .env.example .env
# 编辑 .env，把 replace-me 的 key/password 换成本机值
docker compose up -d
```

然后把 `LANGFUSE_BASE_URL`、`LANGFUSE_PUBLIC_KEY`、`LANGFUSE_SECRET_KEY` 填到 `examples/zh/ai-sdk/.env`。不要提交 `.env`；仓库里只保留 `.env.example` 和变量化的 compose。

可选变量：

- `PORT`：web agent 端口，默认 `5188`
- `OPENAI_BASE_URL`：OpenAI-compatible 网关
- `AGENT_MODEL`：web agent 默认模型，代码 fallback 是 `deepseek-v4-flash`，`.env.example` 预设成 `gpt-4o-mini`

## 跑 eval

另开一个终端（同在 `examples/zh/ai-sdk`，`niceeval` 已是本项目依赖）：

```sh
pnpm exec niceeval exp list --evals           # 列出当前示例里的 eval
pnpm exec niceeval exp compare-models  # 跑 compare-models 实验组
pnpm exec niceeval exp compare-models weather-tool  # 在实验组里只跑某个 eval
```

`baseUrl` 写在各 `experiments/*/*.ts` 文件里（`compare-models/` 组指向本机 `http://127.0.0.1:5188`），adapter 自己不读 env、`niceeval.config.ts` 也不管连接参数。换个被测实例只改对应 experiment 文件里那一行。

跨模型对比写**多个实验文件**：`experiments/compare-models/` 下每个文件钉一个 `model`（`model` 是单个字符串，不接受数组）。

`webAgent()` 是 Direct Agent，所以不会创建 Sandbox；如果 eval 里使用 `t.sandbox.diff`、`t.sandbox.fileChanged()` 或 workspace 文件断言，需要改用 Sandbox Agent。

这组 eval 包含非 optional 的 Judge 断言，因此必须设置 `OpenAIProvider` 默认读取的 `OPENAI_API_KEY`（或用 Provider 的 `apiKeyEnv` 指定别的变量名）；缺少 key 时断言会记为 `unavailable`，Attempt 会 `errored`。若只想跑确定性断言，应删除 Judge 断言；只有明确接受证据缺席时才链 `.optional()`。
