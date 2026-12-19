# Amp CLI

使用 `ampAgent` 在 Sandbox 中安装并运行 Amp CLI（`@ampcode/cli`，命令名 `amp`）。

```ts
import { ampAgent } from "niceeval/adapter";

const agent = ampAgent({
  skills: [{ kind: "local", path: "skills/review/SKILL.md" }],
  mcpServers: [
    { name: "browser", command: "npx", args: ["-y", "server"] },
    { name: "team-memory", url: "https://mem.example.com/mcp/", headers: { Authorization: `Bearer ${process.env.MEM_API_KEY}` } },
  ],
});
```

接入字段：`apiKey` 对应 `AMP_API_KEY`，支持字符串或懒求值函数；省略时先读宿主 `AMP_API_KEY`，缺失时回退本机 `amp login` 保存的 `$XDG_DATA_HOME/amp/secrets.json`（按目标端点查找 `apiKey@<url>`）。`baseUrl` 是自定义 Amp 端点，对应 `AMP_URL`，省略时读宿主 `AMP_URL`，两者都没有则使用官方端点 `https://ampcode.com/`。

需要本机已登录 Amp CLI 转发（如 Google AI Ultra 账号）时设置 `localRelay: true`（或 `{ runnerId, timeoutMs }`）。Runner 仅在存在待执行 Attempt 时启动一次宿主 `amp --no-tui`，同一次 Invocation 内多个 Experiment 共享该进程并在结束或中断时自动回收。设置 `checkEndpoint: true` 可在 Attempt 启动前从沙箱探测 Amp 端点可达性，不破坏 Sandbox before 缓存链。

`version` 钉 npm `@ampcode/cli` 的精确版本；省略时用 NiceEval 钉的默认版本。不接受 `latest` 或版本范围表达式，确保执行身份与结果沿用可复现。

模型选择归 Experiment 的 `model` 维度，新会话透传 `--model`。推理档位归 Experiment 的 `reasoningEffort`，新会话透传 `--effort`。未声明 Experiment `model` 时可用 `mode` 指定 Amp 模式（如 `"low"`、`"medium"`、`"high"`、`"ultra"` 或 `"claude-code"`，对应 `--mode`）；同时给出 Experiment `model` 与 `mode` 会在 send 前拒绝，避免互相覆盖。

## 鉴权与环境隔离

Adapter 在每个 Attempt 的临时状态目录下隔离 `XDG_CONFIG_HOME`、`XDG_DATA_HOME`、`XDG_CACHE_HOME` 与 `AMP_SETTINGS_FILE`，不继承宿主机或镜像中已有的 Amp 登录态与配置。`AMP_API_KEY` 只注入受管 `amp` 进程，不写入配置文件或 Record。

`env` 为每次 `amp` 进程追加环境变量；`AMP_API_KEY` 与 `PATH` 是保留键，出现在 `env` 中时在构造期抛 `TypeError`。`apiKey`、`env` 值与 MCP 凭据全部登记为 Attempt 敏感值做脱敏，不进入执行身份。

## 驱动面

每次 send 运行一次有界的非交互执行命令并读完 NDJSON 输出：

```sh
amp [threads continue <session_id>] --execute=<text> --stream-json-thinking \
  --dangerously-allow-all --no-ide --no-color --no-notifications \
  --no-archive-after-execute --settings-file <path> [--mcp-config <path>] \
  [--model <m> | --mode <m>] [--effort <e>]
```

- 首轮不带线程 ID；`system`、`user`、`assistant` 或 `result` 帧里的 `session_id` 写入 `ctx.session.capture()`。
- 续轮使用 `amp threads continue <session_id>` 恢复对话。`t.newSession()` 清空会话 ID，开启新线程。
- 提示词以 `--execute=<text>` 单个参数传入，避免以 `-` 开头的题面被命令行误判为选项。

## 行为轨与扩展

parser 解码 `--stream-json-thinking` 输出的 `system`、`user`、`assistant` 与 `result` 帧：

- `assistant` 消息中的 `text` 块投影为助手消息，`thinking` 块投影为 `thinking` 事件。
- `tool_use` 与 `user` 帧中的 `tool_result` 按 `id` / `tool_use_id` 配对为工具 operation；`shell_command` 等 shell 工具归一为 `shell` 并标为协议不透明命令，其余工具标为非命令。
- 原生 `skill` 工具调用的 `name` 或 `skill` 入参归一为 `skill.loaded`，不重复记为普通工具调用。
- 未知帧类型或未知内容块不进入 `Turn.events`；该轮事件与动作证据标为 partial，并在 Attempt 收尾时记入 `agent-event-unrecognized` warning。
- 进程非零退出、NDJSON 无法解析、缺少 `result` 帧或 `result` 报告错误时，以 `SendFailure` 失败并保留已观测的事件与用量。

Skills 装进项目级 `.agents/skills/<name>/`，由 Amp CLI 原生发现。`mcpServers` 写进本 Attempt 隔离的 JSON 文件并经 `--mcp-config` 传入。`settingsFile` 相对项目根解析并原样上传到本 Attempt 的 `settings.json`，保留键为 `amp.mcpServers` 与 `amp.updates.mode`。安装后与收尾 Hook 走 `before` 与 `after`。

## Prebuilt environment

Adapter 的必填 install 用 PATH 上 `amp --version` 的精确版本作探测；预装命中即快速返回，未命中时由 identity 匹配的 Installer 安装锁定版本并复检。
glibc Linux（x64 / arm64）与 macOS（x64 / arm64）优先使用官方自带运行时的原生包 `@ampcode/cli-<os>-<arch>`，不要求任务镜像自带 Node 或 npm。
`before` 不安装 CLI，只写本 Attempt 的配置与扩展。

用量口径见 [cost.md](cost.md)。
