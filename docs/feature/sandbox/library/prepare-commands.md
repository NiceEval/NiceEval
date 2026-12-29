# 内置 before action —— gitCheckout、shell 与命令计划

本页定义最常见昂贵动作的官方写法：`gitCheckout()`、`shell()`，以及 `niceeval exp --dry=steps` 怎样在创建任何 Sandbox 前展示它们的 identity、依赖与缓存资格。

这些内置 action 都实现普通 `SandboxAction` 协议，identity 由纯数据参数构成。Runner 不按 action 名称决定顺序；依赖 DAG 与 `changeFrequency` 统一决定执行位置。

## 不用 before action 安装 Agent CLI

before action 面向题目或实验自己的运行依赖：安装系统工具、检出 fixture、预热数据或写入这次实验的配置。
选择 `codexAgent()`、`claudeCodeAgent()` 等内置 Sandbox Agent 时，CLI 的检查与安装由对应 Adapter 自动完成；作者不需要复制官方安装脚本，也不应把它写进题目 fixture。

Adapter 知道目标 CLI 的精确版本、官方发行物、目标平台与复检方式。这些信息进入 Agent 身份和结果可比性；把安装降成手工编写的普通脚本会丢失该绑定，并让用户维护两份版本声明。
需要在最小云端模板上预热共享依赖或官方同步版本时，使用本页提供的声明式预设（例如与 `DEFAULT_CODEX_CLI_VERSION` 单源同步的 `codexCli()`），不要手抄第三方安装脚本。
需要安装的不是被测 Agent，而是实验自身的工具时，使用本页的 `shell()`、预设动作或第三方 `defineSandboxAction()` family。完整分工见 [Adapter · Agent Install](../../adapters/architecture/agent-install.md)。

## 导出入口

```typescript
import {
  checkEndpointReachable,
  codexCli,
  codexCliLayer,
  commonCliTools,
  commonCliToolsLayer,
  DEFAULT_CODEX_CLI_VERSION,
  gitCheckout,
  nodeRuntime,
  nodeRuntimeLayer,
  secretEnvFile,
  shell,
  workspaceInstructions,
} from "niceeval/sandbox";
```

## `gitCheckout()`:源码检出

```typescript
interface GitCheckoutActionInput extends SandboxBeforeActionOptions {
  readonly repository: string;
  readonly ref: string;
  readonly to: string;
  readonly sparse?: { readonly include?: readonly string[]; readonly exclude?: readonly string[] };
}

declare function gitCheckout(options: GitCheckoutActionInput): SandboxAction;
```

```typescript
export default defineEval({
  sandbox: sandboxLayer()
    .before(gitCheckout({
      id: "fixture-repo",
      repository: "https://github.com/acme/fixture-repo.git",
      ref: "9e107d9d4f6a6af8f1d53d4dc37b22d7d98c23af",
      to: ".",
      changeFrequency: changeFrequency.rare,
    })),
  async test(t) {
    await t.send("完成仓库中的目标任务。");
  },
});
```

语义:

- 目标目录得到 HEAD 指向完成态 commit 的 Git checkout；`to` 是 workdir 相对路径。
- `ref` 必须是完整 40/64 位 commit object id；V1 不接受 branch、tag、`HEAD` 或默认分支。
- identity 包含规范化 repository、完整 commit、`to`、sparse 选择、action id、频率与祖先前缀。
- 只接受无凭据的公开 HTTPS repository。凭据仓库使用 opaque callback 或受信任系统发布的不可变内容 handle。

调用方若从 branch、tag 或默认分支取得版本，必须先在自己的可信发布流程中查询它当前指向的 commit，并把完整 commit 固定到声明中；移动 ref 不能直接进入可缓存 action。

`gitCheckout()` 装载的是 Agent 应当看见的题目起点。
隐藏判分材料不走它,仍按[本地测试文件](../../eval/use-case/criteria-files.md)的规则在 `send` 区间后经普通上传进入。

## 工具安装：一个 `shell()` Action

```typescript
export default defineExperiment({
  sandbox: e2bSandbox({ template: "base-node-22" })
    .before(shell({
      id: "install-mempal",
      command: `
        set -eu
        if mempal --version | grep -q '^0.9.0$'; then exit 0; fi
        npm install --global mempal@0.9.0
        mempal --version | grep -q '^0.9.0$'
      `,
      changeFrequency: changeFrequency.rare,
    })),
  adapter: codexAgent(),
});
```

语义:

- 整段 script 是一个 `shell()` Action，也就是一个 `sandboxStep.exec()`；它的 command、调度 metadata 与显式 immutable inputs 共同进入自动指纹。
- shell 自己可以使用 `if` 做幂等探测，但 V1 `SandboxStep` tuple 仍是无分支的线性列表。NiceEval 不读取 shell 语法生成另一棵 action DAG，也不为探测分支建立内部 prefix。
- script 的任一非零退出都使整个 action 失败并归入 `sandbox.before.<owner>`；只有整个 script 成功后才允许捕获。
- 普通 shell、网络与时钟读取是否确定由作者承诺。版本、下载内容身份和安装协议必须固定；NiceEval 不对 script 做通用污点证明。
- 需要实例 handle、secret、租约或外部会话时使用普通 callback before，并接受 opaque barrier。

### 脚本文件与显示名

脚本超过几行时放进独立文件，用 `script` 代替 `command`：

```typescript
shell({
  id: "inner-python-runtime",
  label: "组装带 Node 的 Python runtime 镜像",
  script: new URL("./inner-python-runtime.sh", import.meta.url),
  user: "root",
})
```

脚本文件仍只承担一步。装 Node、装 pnpm、拉镜像各是一步，就写成链上相邻的几个 `.before()`，不要合进一个文件（[T-36](../../../taste.md#t-36)）；这样进度、失败归因与缓存前缀都落在实际的步骤上。

- `script` 接受 Eval 或 Experiment 模块相对的 `file:` URL，与 `command` 二选一；两者都给或都不给在 planning 失败。
- planning 根据 URL 定位文件并读取一次，严格按 UTF-8 解码，不改写换行。URL 不接受 query 或 fragment；不存在、不可读、非文本或 realpath 穿出项目根时 planning 失败并写出路径，symlink 不能绕过边界。
- 原始文件 bytes 的 digest 进入自动指纹，执行消费同次读取后冻结的内容，不在执行时重读文件。改脚本一个字节就让这一步及其后缀重新执行（[T-30](../../../taste.md#t-30)）。主机绝对路径不进入指纹，项目相对路径只作声明位置诊断；同内容的文件改名不改变这部分身份。
- 文件内容原样交给 shell，不做插值。需要传值时用 `env` 声明子进程变量，值进入指纹。
- `niceeval exp --dry=steps` 同时显示项目相对路径、内容摘要与完整脚本，遵守下文命令计划的多行显示规则，不另设 `--full` 模式。

Human 进度行只写 `label`，省略时写 `id`，不写命令文本。
`label` 提供时须非空、不含控制字符，长度不设上限，人读进度行按终端宽度折叠；它只用于显示，不参与动作或结果身份。
`shell()`、`gitCheckout()`、`uploadDirectory()` 与第三方 family 的实例都遵守这条规则；静态完整命令由 `niceeval exp --dry=steps` 提供，实际执行命令由 `show @<locator> execution` 提供。`timing` 只提供阶段归因与耗时。

template 预装只是让版本检查首测即成功的一种手段。
声明照常保留；预装缺失或漂移时命令现场补齐。

安装进 workdir 的内容会成为 action artifact 的一部分；restore 后仍存在。Sandbox reuse reset 必须回到包含 physical prefix 的 verified baseline，不能只按旧 workdir 规则猜测安装是否存续。分摊判据见 [沙箱预置放哪](README.md#沙箱预置放哪)。

## 官方声明式预设与宿主机端点预检 {#sandbox-presets}

为减少下游重复编写环境准备脚本，`niceeval/sandbox` 提供一组基于 `shell()` 构造、可进入 before 缓存的声明式 `SandboxAction` 预设，并支持 `id`、`label`、`changeFrequency`、`dependsOn`、`requires`、`provides` 等调度选项：

- `commonCliTools(options?)` / `commonCliToolsLayer(options?)`：按需安装常用 CLI 工具（默认 `ripgrep`、`jq`、`python3` 及可选 `python` 软链），支持经校验的 `extraAptPackages`；输入排序去重并幂等探测、安装与复检。
- `nodeRuntime(options)` / `nodeRuntimeLayer(options)`：按精确版本号从官方 npm 平台包安装固定 Node.js 二进制到 `binDir`（默认 `/usr/local/bin`），不依赖 nvm 或已有 Node 运行时。
- `codexCli(options?)` / `codexCliLayer(options?)`：按精确版本安装 `@openai/codex` 原生平台二进制与可选 `apply_patch` 软链，默认绑定单源常量 `DEFAULT_CODEX_CLI_VERSION`（同时导出 `DEFAULT_CLAUDE_CODE_CLI_VERSION`、`DEFAULT_AMP_CLI_VERSION`、`AGENT_BASELINE_VERSION`），拒绝浮动版本。
- `workspaceInstructions(options)`：按内容摘要将说明文本以 `append`、`replace` 或 `create-if-missing` 写入工作区相对路径（默认 `AGENTS.md`）。新建文件时默认自动写入 `.git/info/exclude`，避免污染 Agent 的 `workspace.diff`。

宿主机侧在分配云端 Sandbox 之前，可用 `checkEndpointReachable(options)` 预检 OpenAI 兼容或自定义模型网关：

- 支持 `baseUrl`、`path`（默认 `"/models"`）、`apiKey` / `apiKeyEnv`、自定义 `headers`、`timeoutMs`、`requireOk`、`allowedStatuses`，以及默认开启的 `cloudflareAccess`（自动附加环境变量中的 Cloudflare Access 凭据头）。
- 传入 `requiredModels` 时，校验 HTTP 2xx 与 JSON `{ data: [{ id }] }` 响应体，缺模型或格式无效时抛出带结构化 `reason` 与 `missingModels` 的 `EndpointReachabilityError`。
- 始终拒绝 `403`、`5xx` 与网络超时错误，并在错误信息与 `cause` 中彻底脱敏密钥与凭据头。

## 运行期凭据注入：`secretEnvFile()` 与 `credentials`

需要把宿主机密钥或网关配置以 `.env` 形式带入 Sandbox 时，使用运行期 opaque command `secretEnvFile()`。它不进入 BeforeCache 快照。

- `secretEnvFile({ id, path, vars, mode? })` 在执行期从宿主机环境变量按 `vars` 顺序解析，通过 `context.credentials` 自动登记脱敏集合，写出 shell-quoted `.env` 并设置 `chmod 0600`。每个字段支持直接环境变量名、`{ fromEnv, required?, validate?, sensitive? }`、`{ jsonFromEnv, allOrNone?, required?, sensitive? }`（把一组映射成对校验并序列化为 JSON 对象字符串）或静态 `{ value, sensitive? }`。
- `Experiment.before`、`SandboxCommandContext` 与 `AgentContext` 共享统一的 `credentials` 能力（`register` / `env` / `envMap`），由 Effect `NiceEvalCredentials` 服务支撑；Invocation 级注册自动继承到该次 Invocation 内的全部 Attempt。
- 针对具体被测应用的业务探活或自定义健康检查属于下游题目逻辑，在下游使用 `defineSandboxCommand()` 与 `shellQuote()` 组合即可，不放进核心 Sandbox 导出。

## 缓存边界

- `gitCheckout()`、`shell()` 与第三方 `defineSandboxAction()` family 是普通 eligible action。hit 恢复 verified private state，miss replay；Provider unsupported 时真实执行。
- command 与普通 JSON/text 输入由作者声明为非敏感和确定性。需要 credential 的安装必须改用 opaque callback，不能把 token 放进 shell command。
- opaque callback 之后的 action 仍可执行，但不能 publish 共享前缀。
- lookup、restore、capture 或 publish 失败时使用统一 `degraded` 路径，从可信短前缀或 Base 最多干净 replay 一次。

## `niceeval exp --dry=steps` 的可证明边界

`niceeval exp <experiment> <eval> --dry=steps` 按配置的每条 Attempt 展示 before。复用 lane 另带每台实际实例各自套用的 physical lifecycle template；每个候选 dispatch Planned attempt 都列出自己的 before 与 agent.install。debug 不读取 carry 或 cache，固定显示 `cacheLookup: "not-probed"`。

命令工厂把执行闭包已经消费的同一份规范化数据私绑到计划：

- `command(executable, args, { id, ...options })` 精确投影 argv 数组。
- `shell({ id, command, ...options })` 精确投影 command。单行使用 JSON string；多行在 human 的独立区域框内按原始行显示，并保留缩进、空行与末尾换行。
- `shell()` 投影完整 command，但始终是一个 prefix node；script 内的条件与子命令不是嵌套 action。
- `gitCheckout()` 显示 repository、作者 ref、完成态 commit、sparse 选择、目标、频率、依赖、缓存资格与 prefix identity。
- 普通 `.before(async (sandbox) => …)` 与 `defineSandboxCommand(identity, run)` 的 `run` 都标为 opaque。公开 identity 可由作者自行命名，不能拿 id / inputs 猜它会执行什么。

`cwd`、`user`、`timeoutMs` 与 env key 可以展示；env value 与 stdin 只记 redaction，不进入 human / JSON 命令计划。argv 与 shell script 本身会原样进入计划，因此不得直接嵌 token、密码或私有正文；用 env、credential provider 或受管内容通道传递秘密。

这个输出回答“按当前静态计划，哪些命令分支可能位于哪里”，不预测探测命令是否命中、不运行 callback，也不是成本估算器。实际分支与命令结果仍由运行后的 execution 证据回答。

## 不做什么

- 不新增执行频次、window scope 或按配对的替换表;内置命令在两层 layer 的既有位置执行。
- Agent 前 fixture 使用 `uploadFile()` / `uploadDirectory()` action；隐藏判据使用 `sandboxContent.*()` 登记，在 `test(t)` 中传入。
- 不提供 `t.sandbox.cloneRepo` 一类 test 期装载 API；`gitCheckout()` 是 before action。
- Provider 不支持跨 Invocation 前缀时真实 replay，不能伪造 hit。

## 相关阅读

- [Sandbox Layer](layers.md) —— before action、command identity 与 opaque 规则。
- [三方准备时序](../architecture/lifecycle.md) —— occurrence、缓存满足与错误归属。
- [Sandbox 复用](reuse.md) —— reset、复用池键与污染诊断。
