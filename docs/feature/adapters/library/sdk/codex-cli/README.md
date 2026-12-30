# Codex CLI

使用 `codexAgent` 在 Sandbox 中自动准备并运行 Codex CLI。

## 自动准备官方 Codex CLI

`codexAgent()` 自带官方 Codex CLI 安装层。作者只选择 Agent，不需要在 Eval、Experiment 或题目 fixture 中重复写安装脚本。
每条 Attempt 进入 Agent 前，Adapter 检查 sandbox 内的 Codex CLI 是否满足锁定版本；缺失时准备并安装与目标平台匹配的 OpenAI 官方发行包，随后确认 CLI 已可用。

这条准备路径不依赖题目网络，也不要求任务镜像自带 Node 或 npm。Prebuilt environment 中已有相同版本时，检查会直接命中；预装是加速路径，不是正确性的前提。

它不在题目 Sandbox 内执行 `curl -fsSL https://chatgpt.com/codex/install.sh | sh`。评测需要锁定版本、可校验 npm tarball 和不受题面网络影响的安装；Adapter 在宿主准备对应平台的官方 `@openai/codex` 发行包，再上传、解压并链接原生 CLI。

Human live 面板会依次显示 `checking Codex CLI <version>`、`installing official OpenAI Codex CLI <version>` 与 `Codex CLI <version> ready`。这是 Codex Adapter 声明的短期进度，不进入 JSON、落盘结果或 Sandbox 身份。

安装过程属于 Agent 层，而不是 Sandbox layer 的 `before()`。后者只放题目或实验自身的运行依赖，例如系统包、数据、预热和内部工具。完整的身份、平台与失败归属契约见 [Agent Install](../../../architecture/agent-install.md)。

```ts
import { codexAgent } from "niceeval/adapter";

const agent = codexAgent({
  skills: [{ kind: "repo", source: "acme/codex-skills", ref: "v2" }],
  mcpServers: [
    { name: "browser", command: "npx", args: ["-y", "server"] },
    // 远程 Streamable HTTP 端点:写 url,headers 逐字进请求头
    { name: "team-memory", url: "https://mem.example.com/mcp/", headers: { Authorization: `Bearer ${process.env.MEM_API_KEY}` } },
  ],
  plugins: [{
    // name 必须等于 acme/codex-plugins 仓库 manifest 里声明的 name,不是随意起的别名
    marketplace: { name: "acme-plugins", source: "acme/codex-plugins", ref: "v2", sparse: [".agents", "plugins/repo-map"] },
    name: "repo-map",
  }],
  // 安装全部完成后按序跑的用户脚本(如插件自带的 before 脚本),见 Adapter · 安装后运行脚本
  before: [async (sandbox) => { await sandbox.runShell("python ~/.codex/plugins/repo-map/scripts/before.py"); }],
});
```

stdio 形态的 MCP 写成 `[mcp_servers.<name>]` 的 `command`/`args`/`env`；HTTP 形态写 `url`，`headers` 进 `[mcp_servers.<name>.http_headers]` 子表。
`marketplace.sparse` 列出 sparse 拉取的路径，每个元素生成一个 `--sparse <path>`（codex 的 `--sparse` 必须带路径参数、可重复），大仓库只拉插件所需路径；省略或空数组即全量 clone。
它只影响拉取速度，不影响装出来的内容，manifest 不记它。

鉴权与路由支持基础端点与网关认证。`apiKey` 是代理 / OpenAI API key，省略时读 `CODEX_API_KEY` env var。`version` 钉 npm `@openai/codex` 的精确版本；省略时用 NiceEval 默认版本，不接受 `latest` 或范围表达式，不同精确版本拥有独立执行身份与 Sandbox 复用池。`baseUrl` 是 OpenAI 兼容代理端点（如 `https://s2a.example.com/v1`），省略时读 `CODEX_BASE_URL`。

`headers` 是传给自定义 provider 的静态 HTTP 请求头（如 Cloudflare Access 的 Service Token 头）；`headersEnv` 把请求头名映射到宿主 env var 名，按 `env_http_headers` 写入并透传脱敏。声明 `headers` 时，Adapter 将其写入 `[model_providers.s2a.http_headers]` 并脱敏。若当前进程变量集合存在 `CF_ACCESS_CLIENT_ID` 与 `CF_ACCESS_CLIENT_SECRET`，还会写入 `env_http_headers`；两个变量只配置其一时报错。设置 `checkEndpoint: true` 可在 Attempt 启动前从沙箱探测模型网关可达性并自动附带已配置请求头与脱敏，不破坏 Sandbox before 缓存链。模型选择不在这里——它归 experiment 的 `model` 维度。

## Agent 进程 env var

`env` 为该 Session 的 Codex app-server 进程追加 env var；Codex 启动的 Session Hook、MCP 动态 header 与命令子进程都从该进程继承。

```ts
const memorySpace = "memorybench-nowledge";
const agent = codexAgent({
  env: { NMEM_SPACE: memorySpace },
});
```

env var 只经 Sandbox 命令 options 注入，不拼进 shell 文本，也不进入安装 manifest。Adapter 把全部声明值按潜在敏感值登记；timing、execution 与错误证据落盘前会脱敏。
`CODEX_API_KEY` 仍由 `apiKey` 或宿主同名 env var 提供，Adapter 的鉴权值替换 `env` 里的同名键。

env value 不进入 carry 身份。`NMEM_SPACE` 这类会改变被测行为的非敏感值还要写进
`defineExperiment({ flags: { memorySpace }, ... })`，或写进所属 Plugin identity。token 与 API key
只放在私有 env 通道；单独轮换凭据不会让旧结果失效。

唯一的例外是 `PATH`：它是 Sandbox 受管变量，`env` 里出现 `PATH` 键在 `codexAgent()` 调用时同步报错，不留到 before 才发现值被静默丢弃。需要扩展 PATH 时改用 Sandbox factory 的 `pathPrepend`（见 [Sandbox · PATH：受管变量与 pathPrepend](../../../../sandbox/library/README.md#path受管变量与-pathprepend)）。

`configFile` 是运行 niceeval 的机器上的本地路径，不是 Sandbox 内路径；它相对本地项目根定位，指向一份完整的 Codex `config.toml`：

```ts
const agent = codexAgent({
  configFile: "configs/codex/no-web.toml",
});
```

项目根是执行 niceeval 时包含 `niceeval.config.ts` 的当前工作目录，不是当前 Eval 或 Experiment 文件的目录。
字段只接受项目根内的相对路径。
`configs/codex/no-web.toml` 与 `./configs/codex/no-web.toml` 合法；包含 `..` 的路径、绝对路径、`~` 路径和解开符号链接后逃出项目根的路径都在 before 阶段报错。

文件内容直接使用 Codex 官方 TOML；例如 `web_search = "disabled"` 关闭内置联网检索。
Adapter 从本地读取文件后上传到隔离的 Codex 配置目录，原样替换其中原本为空的用户级 `~/.codex/config.toml`；它不继承宿主机配置，也不重新序列化。
Adapter 的模型、provider 路由、MCP 表和 OTel 导出通过独立生成层或 CLI 参数叠加；项目自己的 `.codex/config.toml` 仍按 Codex 官方优先级加载。

保留键是 `model`、`model_provider`、`model_providers`、`model_reasoning_effort`、`mcp_servers` 与 `otel`——出现在文件里 before 报错并点名冲突键。
MCP（含远程 HTTP server）走 factory 的 `mcpServers` 字段，不写进 `configFile`。
文件原始字节的 SHA-256 进入安装 checkpoint key；manifest 只记项目相对路径和 SHA-256，不保存正文。
secret 走 env var，不写进配置文件。

Codex Adapter 把 Skills 写到可发现目录并提供稳定发现指引；Codex 没有独立于 shell 的 Skill Tool，但 `commandExecution` 的结构化 `commandActions` 报告成功读取 `.agents/skills/<name>/SKILL.md` 或 `.codex/skills/<name>/SKILL.md` 时，Adapter 会同时产出 `skill.loaded`。
需要覆盖任意读取方式时，仍可配合 `workspaceAccess` 或检查 Skill 特有结果。

Adapter 为每条 NiceEval Session 启动一个 Codex app-server stdio 连接。
`thread/start` 返回的原生 thread ID 是唯一 session identity。
每次 send 走 `turn/start`，行为轨来自 app-server 的增量通知，工具调用优先按原生 item ID 配对。
每次物理 send 临时订阅未来 frame，并只接收同时匹配 native thread ID 与 turn ID 的 item 生命周期。
终局后的迟到 frame 不进入下一轮 live detail 或行为轨。

除命令、MCP、搜索与文件变更外，Adapter 还归一其余 app-server 结构化 item。
`hookPrompt` 完成后拼接非空片段并产出 `context.injected`（`source: "hookPrompt"`），`contextCompaction` 产出 `compaction`。
`collabAgentToolCall` 映射为 `subagent` 操作，信息性的 `subAgentActivity` 识别后安静忽略。
`imageView` 与 `imageGeneration` 分别映射为非命令工具 `image_view`（`file_read`）与 `image_generation`。

Runner 统一显示 `user:`；Codex Adapter 不从 `userMessage` 提取正文来重复显示。
命令显示 shell 内容，MCP 显示 server、tool 与参数，搜索和文件变更显示查询词或路径。
子 Agent 调用、图片查看与生成、Hook 注入与上下文压缩均显示简短活动文案，不暴露原生类型名。

reasoning 存在文本摘要时提取为单行思考概要，缺少摘要时显示 `thinking`；assistant message 提取其实质性阶段自述（commentary）作为活跃进展展示。
这些 detail 只表示当前活动，不进入 Record 或 timeout error；未知 item 不把原生类型名直接显示给用户。

用量来自原生 `thread/tokenUsage/updated` 通知。采集范围与缺失原因见[用量与成本口径](cost.md)。

`request_user_input` 通过 app-server 的 `item/tool/requestUserInput` JSON-RPC request 暂停。
NiceEval 先全量校验同一 native batch 的 request ID、缺失项、重复项与 option，再用原生 RPC ID 一次提交 `answers`。
校验或 transport 写入失败不会清掉 pending batch，可以修正后重试。Adapter 不从完成后的 transcript 反造 HITL。

进程属于 Attempt，而不是单次 send。Agent after 先发送 app-server `shutdown` 并关闭 stdin，随后 Attempt finalizer 等待进程自然退出；仅在有界等待失败时精确终止命令树。
`t.newSession()` 新建另一条独立 app-server/thread，旧 SessionHandle 仍可继续使用。
实际模型可能被网关改写，需要时从 Codex session 侧写读取，不能只信请求参数。

## 执行信任姿态

app-server 在外层 Sandbox 中以 `approval_policy="never"`、`sandbox_mode="danger-full-access"` 运行，thread/turn 同样声明 never 与 danger-full-access。
Adapter 还显式启用 Codex 原生的 `default_mode_request_user_input` feature；锁定版本默认关闭这项工具，不启用时 Agent 无法发起 HITL。

hook 信任 bypass 与审批 bypass 属同一信任层级。沙箱运行是 headless 的，codex 对非 managed 出处的 hook 的交互式信任确认永远无人应答。

不 bypass 时，这些 hook 被静默跳过且零报错，插件依赖的注入和捕获行为会整体失效。

沙箱里的每个 hook 出处都由实验配置显式声明（`plugins`、`before`、`configFile`），声明即审计，因此不设开关。
app-server 没有 `exec --dangerously-bypass-hook-trust` 这一顶层 flag；Adapter 在
`thread/start.config` 中传入 runtime-only `bypass_hook_trust = true`。Plugin hook 的声明与配置仍只来自本 Attempt before。

## `apply_patch` 在登录 shell 中可用

Codex CLI 启动时把自带的 `apply_patch` 等命令放进一个临时目录，并把该目录加到子进程 `PATH` 的最前面。
它执行模型命令时使用登录 shell（`bash -lc`）。Debian 系镜像的 `/etc/profile` 会无条件重置 `PATH`，这个临时目录随之丢失。
没有被 Codex 当作原生补丁工具接管的 `apply_patch` 调用就会得到 `command not found`，模型随后浪费若干步去寻找它或改用别的写法。

`codexAgent` 保证：Agent 运行期间，Sandbox 内以 Agent 用户身份执行 `bash -lc 'command -v apply_patch'` 成功，
并且找到的命令就是锁定版本 Codex CLI 自带的补丁工具，接受 Codex 的 `*** Begin Patch` 格式。
这条保证属于 Agent install，与 CLI 版本一起检查；预装镜像缺少它时由 Adapter 补上，而不是要求作者在 Sandbox layer 里安装。

探测命中需要两件事：PATH 上的 `codex` 报告锁定版本；登录 shell 里的 `apply_patch` 指向该版本的 Codex 原生二进制。
探测不要求 `codex` 本身是原生二进制。用 `npm install -g @openai/codex@<锁定版本>` 装出来的 `codex` 是 JS 启动器，
这是 OpenAI 官方的安装方式，也是多数预装镜像的做法，必须算作已安装。

只有第二件事不满足时走就地修复（[Agent Install](../../../architecture/agent-install.md#agentinstall-相位runner-组装的循环)）：
在已有安装里找到原生二进制，并在登录 `PATH` 上已存在、可写的目录里建立 `apply_patch` 链接。
原生二进制的位置按安装形态确定：`codex` 自身就是原生二进制时用它；npm 安装时是包内平台可选依赖的 `vendor/*/bin/codex`。
找不到原生二进制时修复失败，循环照常安装锁定版本的官方发行包。
Adapter 不修改 `/etc/profile`、不改变 Agent 用户登录 shell 的其它 `PATH` 条目，也不提供自己重新实现的补丁工具。

## Prebuilt environment

`codexAgent` 在 PATH 上检查 `codex` 的精确版本。预装命中会直接进入运行；未命中时，内置安装层自动准备锁定版本的官方发行包并确认安装结果。
`before` 只写本 Attempt 的鉴权、原生配置与扩展。预装只是快速路径，不是正确性前提。
E2B 官方 `codex` template 与 NiceEval 公共模板 `correctroads-default-team/niceeval-codex`（CI 钉 release tag）都是可用起点；构建项目自己的镜像/模板见 [Sandbox · Prebuilt environment](../../../../sandbox/library/prebuilt-environments.md)。

Codex 原生 Plugin 使用 Codex 专属 factory 字段。
Codex SDK 的服务接入是另一种形态，见 [Codex SDK](../codex-sdk/README.md)。
