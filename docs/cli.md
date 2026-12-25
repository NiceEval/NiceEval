# CLI —— 内部架构

`niceeval` 把命令输入分到运行、读取与恢复三条路径。面向用户的命令和选项由各 Feature 的 CLI 页定义；本页只定义入口模块的责任边界。

日常使用只需要 `init`、`exp`、`lint`、`show`、`compare` 与 `view`。`run`、`sandbox` 与 `docker` 只在维护时使用；根帮助逐条列出前者，用一行列出后者。

- [Experiments CLI](feature/experiments/cli/README.md) 定义 `exp` 及其子命令、机器反馈和 Invocation receipt。
- [Run CLI](feature/run/cli.md) 定义 Run 生命周期、canonical Record 交付与外部 artifact 导入。
- [Inspection CLI](feature/inspection/cli.md) 定义 `show` 与 `compare` 的对象寻址、终端输出与机器 document。
- [Insight CLI](feature/insight/cli.md) 定义 runtime `view` 的输入、输出与 lifecycle。
- [Lint CLI](feature/lint/cli.md) 定义 `lint` 静态检查的参数、内置规则、输出与抑制注释。
- [Sandbox CLI](feature/sandbox/cli.md) 定义留存 Sandbox 与远端 snapshot 缓存的管理入口。
- [Docker cache CLI](roadmap/sandbox-cache-lifecycle/cli.md) 定义 Docker cache 与 BuildKit 管理。
- [Getting Started](getting-started.md) 定义 `init` 建立项目入口后的第一条使用路径。

## 模块边界

| 区域 | 职责 |
|---|---|
| `src/cli/` | 聚合冻结 contribution、定位 root、应用级 help/version、信号、最终退出状态与唯一 runtime。 |
| 各 Feature 的 `cli/` | 自己命令的 option schema、command help、参数组合、呈现与领域退出判定。 |
| `experimentHost` | 当前目标及适用性输入，以及 `exp`、`--dry` 各级别与 `exp accept` 的发现、计划、运行和采用。 |
| `runHost` | Run 的 list、get、delete 与 recover 领域操作；canonical Record publication 留在内部 adapter。 |
| Inspection protocol + internal source adapter | `niceeval/inspection` 提供固定 registry 派生的 Schema、类型与 decoder；内部 selector 消费 facts，当前 `project.get` 另消费 Host 冻结的目标输入。 |
| `viewHost` | 固定 browser View 的 loopback session、revision 与 refresh。 |
| `runner/`、`record/reader/` | 各自 Host 后的内部调度和读取实现，不是 CLI 直连面。 |

`src/cli/` 只做根路由、应用 capability、进程信号接线和退出码交付。它不定义 Record 文件语义，
不计算报告读数，也不把终端文本当作业务事实。领域 contribution 不直接构造 Runner、reader、Sample、
页面或物理路径，只调用所属 Host 的闭合 operation。

| root command | contribution owner | Host / capability owner |
|---|---|---|
| `exp` | Experiment Host CLI | `experimentHost`；`exp list --evals` 不带 Experiment 时使用 `evalHost.catalog`；`exp status` 是 ephemeral Invocation status，不是可恢复 Record |
| `lint` | Lint CLI | `lintHost.lint` |
| `show`、`compare`、`view` | Inspection / View CLI | 固定 operation 与对象寻址；当前结果由 Experiment Host 准备输入；固定历史不求值源码、不隐式迁移 |
| `run` | Run CLI | `runHost` lifecycle operations |
| `sandbox` | Sandbox CLI | Sandbox registry、detached provider 与 provider 自己的能力 |
| `docker` | Docker CLI | Docker profile、image cache 与 BuildKit；不降格成通用 Sandbox API |
| `init` | Project CLI | `projectHost.initialize` 与窄 filesystem/manifest capability |

## 根路由与 option 所有权

bootstrap 组合各 contribution 的冻结 schema。根 parser 只用聚合 schema 取得 token 的原始索引；第一个
positional token 是 root，路由只删除它。root 前后的 option、值与 `--` 不重排。随后 contribution 必须用
自己的 schema 再检查投影 argv 的语法，所以“聚合层认识一个 option”不等于“每个命令都接受它”。

```console
$ niceeval --json exp list
{"experiments":[]}

$ niceeval exp accept --tag smoke
Unknown option '--tag'
```

第二条在读取 `.env`、求值 config 或连接任何 Sandbox Provider 之前失败。不存在 compatibility-only option、
中央 shadow schema 或静默忽略的跨命令 flag。应用级 help/version、最终 failure/exit、OS signal 与唯一 runtime
留在 CLI core；command help 与领域错误属于对应 contribution。

已并入 `exp` 的旧命令在聚合解析之前识别：`check`、`debug`、`list`、`accept`、`invocation`、`session`、`exp rename` 与 `exp --after`。
它们不执行任何操作，也不读取配置，以与未知命令相同的状态码退出，并给出带原参数的新命令：

```console
$ niceeval check compare/codex --tag smoke
check is now exp --dry=check. Run: niceeval exp compare/codex --tag smoke --dry=check
```

## 从发现到查看的 command ownership

根 CLI 的职责是把 token 交给正确的 contribution，不在根层重复同一领域的入口。`exp list` 列可运行的 Experiment，
加 `--evals` 改列 Eval；`exp --dry=check` 验证 Experiment 与 Sandbox 的选择和 link，`exp --dry` 才继续形成不派发的运行计划。

```console
$ niceeval exp list --evals --tag smoke
Discovered 2 evals:
  onboarding/tool-first  — installs the tool before the first request
  onboarding/tool-retry  — retries after a transient tool failure

$ niceeval exp list compare/codex
compare/codex  codex · gpt-5.6 · 3 attempts · 12 evals

$ niceeval exp compare/codex --dry=check --tag smoke
Sandbox layers linked: 2 pairs.
```

Docker 的 profile、image cache 和 BuildKit 是 Docker contribution 的完整领域，不是通用 Sandbox 的最小公分母。
因此 rich command 仍留在 `docker` 下。
Docker inventory、profile list 与 doctor 的即时 JSON 不附 `format` 或 `schemaVersion`；
管理员提供的独立 Profile descriptor 与持久可执行 GC plan 仍受各自边界约束。

```console
$ niceeval docker cache inventory --json
{
  "scope": { "kind": "domains" },
  "domains": [],
  "providerObservations": []
}

$ niceeval exp --dry=check --json
--dry=check does not support --json: it only checks selection and Sandbox linking. Use --dry for the full plan.
```

第一个命令由 Docker 自己定义 JSON 文档。第二个命令在任何 Provider I/O 前拒绝；它不会因
另一个 contribution 使用同名 option 而接受它。

## 三条数据路径

### 运行

```text
argv
  ↓
experimentHost.plan / run
  ↓
Runner（Host 内部）→ canonical Record publication
  ↓ close + WAL truncate + built-in read-only validation
  ↓
InvocationReceipt
```

`exp` 为每个选中的 Experiment 建立 Run 和 expected Planned attempts。CLI 只调用 `experimentHost`；Host
内部的 Runner 再使用 owner-scoped Run capability 原子发布 Attempt 的固定事实，并用 Member 把 Planned attempt 连接到精确
Attempt。

reuse 与 explicit adoption 形成 reference Member，实际执行形成 origin Attempt。Member 的 action
说明采用或执行的原因；它不是单独的 durable family。

Run 为 `active` 时，create 与已发布 Attempt 已可读取。受控退出关闭 Run 与 writer、checkpoint 并 truncate WAL，再以内建只读
路径验证 canonical `.niceeval/record-4.sqlite`。portable gate 通过后命令才返回 `InvocationReceipt`；调用方按 receipt 的
`createdRunIds` 读取 Verdict、用量、耗时和详情。

### 生命周期命令计划

```text
argv
  ↓
experimentHost.debug()
  ↓
唯一 Experiment × Eval 选择 → link → physical planning
  ↓
commandPlan
  ↓
steps terminal / JSON
```

`niceeval exp --dry=steps` 只调用具名只读 `experimentHost.debug()` 操作。Host 在内部完成发现、选择、link
与 physical planning；CLI 只接收闭合的 commandPlan，不构造或直连 Runner。该操作不创建
Invocation、Run、Record、lease、Sandbox 或 build。

### 查询与查看

```text
canonical .niceeval/record-4.sqlite or hostile external import
  ↓ Node CLI / View Host source adapter
pinned facts
  ↓ internal Inspection selector
closed operation document
  ├─ document codec → outcome union
  └─ viewHost → fixed loopback View
```

`show` 与 `compare` 的 Node source adapter 在短 reader Scope 内打开 facts 后直接调用内部 selector；View Host
同样调用它。`niceeval/inspection` 是两端共享的纯协议入口，不提供 Host alias、Node fallback、reader 或
lifecycle。View Host 只拥有 session、
revision 与 refresh；它不执行 Page、组件、静态目录或 Report 作者回调。

`run:<run-id>` 形成 explicit Run selection。默认本机 Show/View 使用 `project.get` 的当前目标与缺口；
当前 Experiment 下钻也走这个 operation。`overview.get`、`experiment.get`、Run 与 locator 始终是历史读取。
`--record <file>` 选择经过完整验证的 external source，只提供历史读取能力，不替换项目 Record、不求值当前定义。
`project.get` 在这种 external source 上明确返回 `current-target-unavailable`。CLI 不改写历史 Run。

### 恢复

crash 不会把未 publication Attempt 写进 canonical database；遗留 private staging 在下次打开时删除，绝不恢复为事实。
受控中断保留 `active` Run 已发布的 Attempt，并把剩余 Planned attempts 收口。旧 schema 与损坏 database fail closed，不做 compat read、
migration 或 repair；原项目必须用 current NiceEval 重新运行。

## 输出与反馈

一次 Invocation 的 TTY 面板、NDJSON progress 和诊断只服务当前进程。它们可替换、合并或丢弃，不能成为 Record 的持久化协议。

非 TTY Human 在 stdout 追加带 Experiment、Eval 和 Attempt 归属的节流文本进度。采样、去重与空闲 heartbeat 服从 [Experiments 运行中反馈](feature/experiments/cli/README.md#运行中反馈)。

Score Eval 的 `scored` 人读标签只表示完整且有效的评分，完整零分不表示目标达成。标签与 canonical Verdict 的关系由 [Verdict](feature/verdict/architecture.md#score-eval-的-assertion-score-facts) 定义。

CLI 与 Node runtime 只提供英语人读文本。每段文案由产生该反馈的 contribution、feedback renderer 或错误 owner
直接拥有，不经过全局 message key、catalog 或翻译函数。列表、缩进、面板和截断继续由 CLI 呈现能力统一处理；
数量文案使用固定形式，不按单复数选择另一条消息。浏览器 View 的中英文 catalog 属于 View，不与 CLI 共用。

持久化的业务事实由 Experiment Host 内部的 Runner 写入 Record Core 或五个固定 family。终端与
`--json` 可以显示这些事实的当前摘要，但不得从反馈文本反向形成 Record 数据。

`exp --json` 的最后一条机器输出是 receipt。调用方以进程退出状态和该 receipt 判断调用是否结束，再用 `show run:<run-id> --json` 按 `createdRunIds` 读取业务数据。

## CLI 启动 {#cli-startup}

CLI 入口按发布包的 `engines.node` 检查 Node.js 版本。Bun 或版本过低的 Node.js 会在装载命令之前退出，状态码为 `1`。
入口只向 stderr 输出所需的 Node.js 版本与可直接运行的命令，无堆栈。

## 运行时与中断

调度与 Record I/O 使用 Effect 管理有界并发、资源、typed error 与中断；纯选择和状态折叠仍保持普通值。reader、writer lock、文件与流由 Scope 持有，内部调用链不自行启动 Effect runtime。

收到 `SIGINT` 或 `SIGTERM` 后，CLI 请求 Runner 中断。Runner 完成能够完成的 publication 与 Run close，删除 private staging，
再通过同一 portable gate。命令返回 `completion: "interrupted"` 的 receipt；用户中断不是新的 Attempt 业务事实。

argv、配置或 selector 无法建立 Invocation 时，CLI 输出 `error:`，以非零状态结束；此时没有 receipt。
只有有限且确定的命令语法错误才附 `usage:`，有对应公开说明时可以附 `docs:`。CLI 不猜测 Provider、凭据、
网络或宿主运行条件的修复办法。

所有命令组的 Human 输出遵守 [CLI Human 输出设计](feature/experiments/cli/run-feedback.md)。机器 code、
内部身份和状态机字段只进入 JSON、Record 或明确的开发者诊断面，不能直接成为默认终端文案。

## 退出码

退出码结合本次 Invocation completion 与已知 Verdict 计算。业务判定来自本次运行已经发布的 Record 数据，不能由终端颜色、进度行或一个宽摘要代替。

`niceeval exp` 只有一份有优先级的退出码契约，Roadmap 功能不得为自己的 failure 另占状态码：

| 优先级 | 退出码 | 条件 |
|---:|---:|---|
| 1 | `130` | 收到中断信号；受控收尾可以交付 receipt，但不把中断改写为其它结果。 |
| 2 | `2` | 未捕获异常或 rejection 使 CLI 无法按受控路径结算。 |
| 3 | `1` | argv、配置或 selector 未能建立 Invocation；或 Invocation incomplete、required reporter 失败、存在 `failed` / `errored` Verdict 或其它受控执行失败。 |
| 4 | `0` | Invocation 完整结算，required reporter 成功，且没有 `failed` / `errored` Verdict。 |

同一调用命中多项时取表中更高优先级。功能自己的 receipt、diagnostic 与 typed failure 保存细分原因；退出码不复制第二套领域分类。

`niceeval compare --max-drop` 另有一个退出码 `3`，表示证据不足，不能判定候选是否退化。`0` 表示通过，`1` 表示退化或命令失败。
判定规则见[下降门禁](feature/inspection/cli.md#drop-gate)。没有其它命令使用 `3`。

有关 budget、首过即停、失败停止派发和细分错误的规则，见 [Runner](runner.md) 与 [执行失败分类](feature/error-classification/README.md)。

## 相关阅读

- [Runner](runner.md)
- [Record](feature/run/README.md)
- [Inspection](feature/inspection/README.md)
- [Insight](feature/insight/README.md)
