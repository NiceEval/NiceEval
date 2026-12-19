# Claude Code

使用 `claudeCodeAgent` 在 Sandbox 中安装并运行 Claude Code CLI。

```ts
import { claudeCodeAgent } from "niceeval/adapter";

const agent = claudeCodeAgent({
  skills: [{ kind: "local", path: "skills/review/SKILL.md" }],
  mcpServers: [
    { name: "browser", command: "npx", args: ["-y", "server"] },
    // 远程 Streamable HTTP 端点:写 url,headers 逐字进请求头
    { name: "team-memory", url: "https://mem.example.com/mcp/", headers: { Authorization: `Bearer ${process.env.MEM_API_KEY}` } },
  ],
  plugins: [{
    // name 必须等于 acme/claude-plugins 仓库 manifest 里声明的 name,不是随意起的别名
    marketplace: { name: "acme-plugins", source: "acme/claude-plugins", ref: "v1.3.0" },
    name: "safe-shell",
  }],
});
```

`skills`、`mcpServers` 和 Claude Code 原生 `plugins` 均在 before 阶段安装。
Marketplace 连接不代表启用其中所有插件，每项必须显式给出 Plugin 名。

带 `ref` 的 marketplace 先按 ref clone 到 Sandbox，再以本地路径连接，这样 ref 才能固定到 commit。
来源是 `anthropics/*` GitHub 仓库时不能这样做：Claude Code 只接受来自 Anthropic GitHub 组织的远程来源注册官方保留名（如 `claude-plugins-official`），本地路径会被拒绝；CLI 的远程来源只能按 branch 或 tag 浅克隆，无法冻结到 commit。
因此这类来源声明 `ref` 时，`claudeCodeAgent()` 在构造时就以 `TypeError` 拒绝，不留到 before 阶段才失败；去掉 `ref` 即按官方远程来源连接。
MCP 的 stdio 形态写进用户级 `~/.claude.json` 的 `mcpServers` 条目；HTTP 形态写成 `{ "type": "http", "url": …, "headers": … }`。
安装全部完成后要跑的用户脚本走 `before` Hook，见 [Adapter · 安装后运行脚本](../../coding-agent-extensions.md#安装后运行脚本postsetup)。

鉴权二选一。`apiKey` 是 Anthropic API key，以 `ANTHROPIC_API_KEY` 交给 CLI。
`oauthToken` 是 `claude setup-token` 生成的长期 OAuth token，以 `CLAUDE_CODE_OAUTH_TOKEN` 交给 CLI，用 Claude 订阅额度运行，不需要 API key。
同时显式给出两者时构造即以 `TypeError` 拒绝。两者都省略时，先读宿主 `ANTHROPIC_API_KEY`，没有再读宿主 `CLAUDE_CODE_OAUTH_TOKEN`；都没有则在 send 前报错并点名这两个变量。
宿主两个变量都存在时沿用 API key，想用订阅就显式传 `oauthToken`。

Sandbox 里只设置选中的那一个变量，另一个不出现在 CLI 环境中，避免 CLI 自己按优先级换成另一种计费。
Adapter 的 `env` 配置里写这两个变量时构造即报错；选 `oauthToken` 又在 `env` 里设 `CLAUDE_CODE_SIMPLE`（`--bare`，不读 OAuth）也构造即报错。
项目级 `.claude/settings*.json` 的 `env` 与组织 managed policy 仍能在 CLI 内改写鉴权，它们属于被测工作区或外部策略，Adapter 不扫描。
Adapter 以 CLI 初始化时报告的实际鉴权来源为准：来源与选中的鉴权不一致时，该 send 在发出第一条用户消息前失败，错误写出期望与实际的来源，不让 Attempt 在另一种计费下继续运行。

token 与 key 都登记为 Attempt 敏感值，不进入任何身份、manifest 或 Record 正文；换 token 或在两种鉴权之间切换不改变执行身份，沿用规则不受影响。
订阅鉴权下 Runner 的价目估算仍按 API 价格折算，只作参考，不代表订阅的实际扣费，见[用量与成本口径](cost.md)。

`version` 钉 npm `@anthropic-ai/claude-code` 的精确版本；省略时用 NiceEval 默认版本。不接受 `latest` 或范围表达式，不同精确版本拥有独立执行身份与 Sandbox 复用池，方便跨版本对比实验。

`baseUrl` 是自定义 API 端点（代理 / 内网网关），省略时读 `ANTHROPIC_BASE_URL`，两者都没有则用 Anthropic 官方端点。它与两种鉴权都能组合，端点是否接受 OAuth token 由端点决定。设置 `checkEndpoint: true` 可在 Attempt 启动前从 Sandbox 探测模型端点可达性，不破坏 Sandbox before 缓存链。
`maxTurns` 限制单次 send 最多跑几个 tool-use 轮次（透传 `--max-turns`），用于给 eval 成本设上限，省略时用 CLI 原生默认（无限制）。
模型选择不在这里——它归 experiment 的 `model` 维度。

`settingsFile` 是运行 niceeval 的机器上的本地路径，不是 Sandbox 内路径；它相对本地项目根定位，指向一份完整的 Claude Code `settings.json`：

```ts
const agent = claudeCodeAgent({
  settingsFile: "configs/claude-code/no-web.json",
});
```

项目根是执行 niceeval 时包含 `niceeval.config.ts` 的当前工作目录，不是当前 Eval 或 Experiment 文件的目录。
字段只接受项目根内的相对路径。
`configs/claude-code/no-web.json` 与 `./configs/claude-code/no-web.json` 合法；包含 `..` 的路径、绝对路径、`~` 路径和解开符号链接后逃出项目根的路径都在 before 阶段报错。

文件内容使用 Claude Code 官方 settings 词汇；例如 `{ "permissions": { "deny": ["WebSearch", "WebFetch"] } }` 关闭 WebSearch / WebFetch。
Adapter 从本地读取文件后上传到隔离的 Claude 配置目录，原样替换其中原本为空的用户级 `~/.claude/settings.json`；它不继承宿主机配置，也不与它合并。
项目自己的 `.claude/settings.json` / `.claude/settings.local.json` 仍按 Claude Code 官方优先级加载。

保留键是 `model` 与 `env`——模型选择归 experiment，鉴权与 OTel 导出归 Adapter——出现在文件里 before 报错并点名冲突键。
文件原始字节的 SHA-256 进入安装 checkpoint key；manifest 只记项目相对路径和 SHA-256，不保存正文。
secret 走 env var，不写进配置文件。

Adapter 使用 Claude Code 官方 SDK 同款的双向 stream-json 进程协议取得消息、thinking、工具、usage 和原生 session ID，按 `tool_use.id` / `tool_result.tool_use_id` 配对。
Skill Tool 调用归一为 `skill.loaded`。
进程属于 Attempt；多个 send 在同一个原生 session 上写 user frame。`t.newSession()` 创建独立进程与 session，旧 SessionHandle 不会被自动关闭。
首个 user frame 必须等待官方 `control_request / initialize` 的成功响应，确保原生配置与扩展完成初始化。

Human live 面板只在完整 `tool_use` 已带稳定 `id`、`name` 与 `input` 时显示一次 `tool:` detail。
每个官方 `result` frame 是对应 user frame 的 terminal barrier；下一次 send 前存在未消费 frame 时，Adapter 以 ambiguous protocol failure 拒绝继续。
终态 `result.usage` 提供该次 send 的聚合用量，不能与 assistant 消息上的用量重复相加；终态没有用量时才使用消息上的观测。

两轮不同工具不会串用上一轮 context，approval resume 也不重复同一 `tool_use.id`。
Runner 单独负责 `user:` detail；这些短命文本不进入 Record 或 timeout error。

`AskUserQuestion` 通过官方 `control_request / can_use_tool` 暂停，不从 transcript 后验推断。一个 native tool batch 的每题 request ID
由原生 `session_id + tool_use_id + stable question index` 派生；control request ID 只用于 `control_response`。NiceEval 在任何 write 前全量校验
duplicate、unknown、missing 与 option，再用一个 `updatedInput.answers` 原子回答整批问题。失败保留 pending，可修正后重试。

Claude Code 自己的 SessionStart / UserPromptSubmit hook 往模型上下文前置的附加文本，在 transcript 里以独立的 `hook_additional_context` 行出现。
配对的 `hook_success` 行只是执行确认、不带上下文文本，不产生事件。
归一为 `context.injected`，`source` 取该行的 `hookName`（如 `"SessionStart"`）。
这条通路只归一「确实注入了文本」的行——hook 有没有执行、执行是否成功是被测 CLI 自己的生命周期，不是 niceeval 的 [prepare command](../../../../sandbox/library/layers.md#command-形状与-identity)，两者不要混着理解。

Claude Code 的原生 OTel 内容默认可能脱敏；行为断言仍以 transcript 为准，OTel 只用于 trace。

## Prebuilt environment

Adapter 的必填 install 用 PATH 上 `claude` 的精确版本作 探测；预装命中即快速返回，未命中时由 identity 匹配的 Installer 安装锁定版本并复检。
`before` 只写本 Attempt 的鉴权、原生配置与扩展。预装只是快速路径，不是正确性前提。
E2B 官方 `claude` template 与 NiceEval 公共模板 `correctroads-default-team/niceeval-claude-code`（CI 钉 release tag）都是可用起点。
构建项目自己的镜像/模板见 [Sandbox · Prebuilt environment](../../../../sandbox/library/prebuilt-environments.md)。

Claude Agent SDK 的服务接入是另一种形态，见 [Claude Agent SDK](../claude-agent-sdk/README.md)。
