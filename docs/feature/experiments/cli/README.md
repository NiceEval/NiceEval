# Experiments —— CLI 反馈模型

`niceeval exp` 选择已签入的 Experiment，建立一个 `invocationId`，并为每个选中的 Experiment 建立 Run。多个
Invocation 可以并发创建各自的 Run。命令结束时返回轻量的 `InvocationReceipt`；完整结果由
receipt 的 `createdRunIds` 构造固定 Inspection request 读取。

CLI 以 `experimentHost.catalog()`、`invocation.plan()` 与 `invocation.run()` 实现 `exp`，以具名只读 `experimentHost.check()` 与 `experimentHost.debug()` 实现
`--dry=check` 与 `--dry=steps`，以 `experimentHost.accept()` 与 `rename` 实现 `exp accept`。运行时 dispatch claim 由
Runner 取得，Run publication 使用 Runner 内部 owner-scoped capability。这些都是 CLI 的 Host composition；Experiment 作者 API
不取得这些协作或持久化能力。

Run 不复制 Invocation 聚合结果；Invocation Session 是 ProjectDatabase 内独立的 durable projection。终态 Session 可由
`exp status --all` 与 `exp status <invocation-id>` 读取，运行中的面板仍只是当前进程内的反馈，不能由 Session 重新构建。

## 命令

```sh
niceeval exp [<experiment-prefix>] [<eval-prefix>] [flags]
niceeval exp --experiment <exact-id> --experiment <exact-id> [<eval-prefix>...] [flags]
niceeval exp ... --dry[=plan|check|steps]
niceeval exp list [<experiment-prefix>] [--evals] [--tag <tag>] [--json]
niceeval exp status [--experiment <prefix>] [--all] [--json]
niceeval exp status <invocation-id> [--json]
niceeval exp accept (@<locator>... | --run <run-id>) [--to <experiment-id>] [--dry]
niceeval exp recover <experiment> [--recover-shared-state <key> ...]
```

`exp` 的位置参数先选择 Experiment ID 或路径前缀，再用后续 Eval ID 前缀收窄。它们只能缩小 Experiment 自己的 `evals` 选择，不能把未选中的 Eval 加回计划。

`--experiment` 可重复，每个值是精确 Experiment ID，或以 `/` 结尾的目录前缀（如 `harness/`）。目录前缀选中该目录下全部 Experiment，不做其它前缀扩展。
展开后重复的 ID 只执行一次；任一值零命中时整次选择失败，不启动部分集合。零命中报错列出可用的目录前缀与精确 ID，列出的每个值都能原样传给 `--experiment`。
使用该选项时，全部位置参数解释为 Eval ID 前缀。选中的实验属于同一次 Invocation，共用全局 `--max-concurrency`、预算与 Record root，每个实验仍建立自己的 Run。

`list`、`status`、`accept` 与 `recover` 紧跟在 `exp` 之后时是子命令，不作为 Experiment 前缀。同名 Experiment 用 `--experiment <id>` 选择。
子命令拼错时按 Experiment 前缀处理：没有匹配就以状态码 `2` 退出，不开始运行。
`exp status` 的字段见 [Run CLI](../../run/cli.md)。

### `exp list`

`exp list` 只做发现和配置求值，不建立 Invocation、不取锁、不启动 Sandbox，也不写 Record。每行显示 Experiment、Agent、model、attempts、已选 Eval 数和 labels；不打印凭据或完整 flags。
labels 以 `labels: cohort=baseline, size=3` 这样的摘要显示；没有标签时显示 `labels: none`，不打印 JSON 对象。

精确 Experiment ID 优先。否则目录段精确匹配，最后一段允许前缀匹配。Experiment 零命中与 Eval 零命中都是具名错误，不降级为空 Invocation。

发现器静态读取[入口声明](../../eval/library/README.md#定义入口的-id)，未声明时从路径推导 ID。先检查静态入口 ID 冲突，再选择并 import 命中的 Experiment。
精确匹配使用最终 ID；目录匹配和文件名前缀匹配使用当前物理位置。`--experiment dir/` 始终只按物理目录选择。
未选中的文件不求值，它在加载期抛错或访问网络都不影响本次命令；选中文件的加载失败照常报错。省略 selector 时加载全部。

加 `--evals` 时改列 Eval，规则见 [Eval 发现](../../eval/cli.md)。

### `--dry`

`--dry` 的任何级别都不开始运行；级别是封闭集合，写错即报错。

| 级别 | 作用 | 读取 Record | `--json` |
|---|---|---|---|
| `--dry=check` | 检查选择、Sandbox link 与[启动前检查](#preflight) | 否 | 不支持 |
| `--dry`、`--dry=plan` | 列出沿用与将要运行的位置 | 是 | 计划文档 |
| `--dry=steps` | 列出一个 Experiment 的逐步准备 | 否 | 命令计划文档 |

`--dry=check` 只接受 `--experiment` 与 `--tag`，`--dry=steps` 只接受 `--experiment` 与 `--json`。其它运行选项对它们没有作用，因此被拒绝，不静默忽略。
`--dry=check` 不读 Record，没有结果库或结果库格式不符时仍可用于 CI。本节余下部分描述 `--dry=plan`。

`--dry` 在固定 cutoff 运行 `project-target/v2`，展示 policy identity、effective options、
每个目标位置的当前 reuse / gap，以及本次 reuse / regrade / execute 动作。
重判动作与不能重判的原因见[预览](../../replayable-grading/cli.md#预览)。完整人读形态见
[dry plan 输出案例](output/dry-plan.md)。

人读原因使用 [Inspection 的人读短语](../../inspection/cli.md#当前-results)；不打印 `gap` 或原因码。
同一行的相同原因聚合为 `Not run yet ×4`，不同原因分别计数；机器计划保留逐位置的完整原因与 issues。

reuse planning 先精确比较当前与历史 Core expected Planned attempt 的 `executionIdentityDigest` 与 `gradingIdentityDigest`，并要求历史 Core
Attempt outcome 为 `completed`。它从 Assertions 折叠可采用 Verdict，再从 Observability 读取完整真实 timing。
source 按每个逻辑位置的 Run create publication revision 选择，包含 pending 与空位置，不回扫更旧 Run。
完整 scored 同样可以沿用；Pass Verdict 与 Score 结果不互相转换。

Assertions/Observability 缺失、partial、损坏或不支持，或 timing 超过当前 timeout，都会形成带真实 issues
的具名 gap。它不会猜成“从未运行”或 duration `0`。

`identity-mismatch`、`grading-identity-mismatch` 与 `adoption-unproven` 位置附带[具名差异或不可解释诊断](../architecture/cache.md#差异说明)，例如 `config:judge.model`
或 `identity-domain-changed`。NiceEval 升级引起的身份差异按[身份域变更](../architecture/cache.md#niceeval-身份域变更)说明必须重判或重跑的变更名。

`--dry` 不建立 Invocation 或 Run。它在一个固定 `PublicationCutoff` 下读取已发布 Attempt；已发布只表示可读，是否可沿用仍由当次 policy 判定。
与相同目标的 `project.get` 相比，运行选项只能改变执行动作；`--rerun all` 不把 covered 位置改成当前 gap。

### 计划配置告警 {#plan-warnings}

`exp` 在计划阶段检查两类配置风险，并在 `--dry` 与正式运行启动前提示。告警不会阻止执行，也不改变指纹或结果复用资格。

| 告警码 | 触发条件 |
|---|---|
| `self-judge` | Experiment 的模型或任一模型角色与生效 Judge 模型相同，包括仅差首个 `provider/` 前缀的同名模型 |
| `experiment-timeout-shorter-than-eval` | 未传入 `--timeout` 时，Experiment 的 `timeoutMs` 小于所选 Eval 的 `timeoutMs` |

`self-judge` 按 Experiment、被测模型与生效 Judge 模型组合去重，同一组合只输出一次。`experiment-timeout-shorter-than-eval` 为每个受截断的 Experiment 与 Eval 配对输出一条告警。

`--dry` 人读输出逐条打印 `warning (<code>): <message>`。`--dry --json` 在存在告警时输出顶层 `warnings` 数组，没有告警时省略该字段。

正式运行在人读模式下启动前将告警写入 stderr。`--json` 模式不在 `start` 之前输出文本，而是在 `start` 之后输出 `event: "warning"` 记录。

### 用户库启动错误 {#user-database-startup-error}

普通运行和 `--dry` 都执行 [UserDatabase 预检](../../sandbox/data-model.md#user-database-preflight)。
旧格式使命令非零退出。人读输出报告一次错误，说明库路径、原因和修复顺序。
`--json` 输出单条 `event: "warning"`，其中 `level` 为 `"error"`，`code` 为 `"user-database-unsupported"`，`message` 与人读正文一致。
这条记录是普通运行的终态，也是 `--dry` 的错误文档。

### 启动前检查 {#preflight}

选出 Eval 之后、创建 Sandbox 与调用模型之前，`exp` 静态检查选中 Eval 的入口文件。
`--dry`、`--dry=check` 与正常运行执行同一套检查，结果相同。它只拦下必然白跑的 Eval：只要执行到 `test(t)` 末尾，就一定是 `errored`。

| 规则 | 拦下的写法 |
| --- | --- |
| `assertion/score-eval-dangling-check` | 计分题里没有写明用途的检查，见[没有用途的结果](../../assertions/README.md#unused-results) |
| `assertion/score-in-pass-eval` | 非计分题调用 `.score()` |

规则 ID 与 [`niceeval lint`](../../lint/cli.md#内置规则) 相同，但启动前检查的判定更窄，拿不准就不报。以下写法都不拦：

- 默认导出不是单个就地写出 `test(t)` 的定义，或定义函数不是直接从 `niceeval` 导入。
- `t` 传给其它函数，而那里可能跳过这次运行：Eval 加载的项目模块里出现 `skip` 一词，或有模块来自第三方包、无法静态确定，都按可能处理。
- 接收者不能确定是 `t`、它的 Session 或 Turn，例如 `schema.check(...)`。
- 句柄存进变量、作为参数传递或被返回，用途可能写在别处。
- 语句在 `if`、循环、回调、`switch`、带 `catch` 的 `try` 或短路表达式里，不一定执行。
- 语句之前有 `return` 或 `t.skip()`，条件分支里的也算：这次运行可能在到达它之前正常得分，或按作者的意图跳过。
- 没有用途的检查之后还有 `t.skip()`：跳过的运行不检查用途，结果仍是正常的 `skipped`。

语句前后的 `throw` 与 `.require()` 不影响判定：它们只会让这次运行出错、失败或归零，不会让这道题通过或得到大于 0 的分数。
断言方法的名单来自运行时登记断言的同一份定义，不另外维护。

所有问题一次列全，每条给出位置、规则、原因与改法，然后以退出码 `1` 结束。此时没有建立 Invocation 或 Run，也没有写入 Record。
[行级与文件级抑制注释](../../lint/cli.md#抑制注释)照常生效；被抑制的 Eval 照常运行，由运行时报告错误。

`--json` 输出单条终态事件，`diagnostics` 的字段与 `niceeval lint --json` 相同：

```json
{"event":"preflight-failed","diagnostics":[{"ruleId":"assertion/score-in-pass-eval","severity":"error","file":"evals/refund.eval.ts","line":9,"column":5,"message":"…","suggestion":"…"}]}
```

加载与选择阶段的失败（缺少默认导出、语法错误、选择没有命中、同一 Experiment 混用通过制与计分制）也用这个事件输出，`--json` 的 stdout 不为空。没有源码位置的失败省略 `file`、`line` 与 `column`，没有对应规则的省略 `ruleId`。

发现 Eval 需要先加载全部入口文件，因此没有选中的 Eval 有语法错误或缺少默认导出时，整次运行仍会停止。这类失败只报告遇到的第一个。

### `--dry=steps` {#dry-steps}

`--dry=steps` 通过具名只读 `experimentHost.debug()` 显示所选 Experiment 的生命周期命令计划。Eval selector 可省略；省略时规划该 Experiment 自己选中的全部 Eval，给出同一棵批量 command plan。提供 selector 时继续显示唯一 `Eval × Experiment` 配对。CLI
不直连 Runner，也不附带 dry matrix、reuse 或 carry。两个 selector 都必须唯一：精确 ID 优先，否则允许唯一
前缀；零命中或多命中会在 physical planning 前列出排序后的精确候选。

```sh
niceeval exp compare/codex memory/commit0 --dry=steps
niceeval exp compare/codex memory/commit0 --dry=steps --json
```

Eval selector 只能在 Experiment 自己的 `evals` 封闭范围内匹配。选中 Group 的一个成员不会把同组其它 Eval 加回计划，但该成员仍处于 Group lane，Group author 与 Plugin lifecycle 会围住这次 selected slice。省略的成员不参与 cohort compatibility。

人读输出和 JSON 都来自同一棵 Experiment → lane → Planned attempt 树。下面这些步骤都留在真实包裹位置：

- Experiment、Group、Eval Plugin lifecycle 与 Sandbox Plugin lifecycle；
- Experiment/Group/Eval/Agent before/after、Agent runtime、test、cleanup 与 Provider finalizer。

TTY 人读输出不把整棵树放入一个总框。总览、Experiment、lane、Planned attempt 与每个 lifecycle step 都分别使用全仓统一的圆角区域框；各框按计划顺序堆叠，框内列出 position、owner、label、template、命令或不可检查原因、条件与脱敏项。这样每个 Plugin occurrence 和每条 Shell 都有自己的可复制边界。完整形态见
[command plan 输出案例](output/debug-command-plan.md)。

多行 Shell 不折成带 `\n` 的单行 JSON 字符串。框内代码区显示原始行数，并用固定 gutter 保留缩进、空行和末尾换行。单行过宽时，续行仍从同一个 gutter 开始；tab、回车、ESC 与其它终端控制字符显示为转义文本。完整形态见
[多行 Shell 输出案例](output/debug-multiline-shell.md)。

非 TTY、`NO_COLOR` 或过窄终端按同一 Panel 契约逐框降级为无框的标题与正文；节点、字段和顺序不变。`--json` 不携带框线，继续输出同一棵计划树的机器形状。

Human 的 lane 顺序固定为 Group before actions → physical enter → Planned attempts → physical exit → Group after actions。Physical after 与 Provider finalizer 因而始终列在使用该实例的 Planned attempt 工作之后。

可声明的 `shell()` / `command()` 展开为具体命令；不能安全检查的 callback 标为 `RUNTIME ONLY`。每个 action 使用独立圆角框，显示 owner、阶段、执行时机与推导依据。

同一框用普通短语显示声明顺序、依赖与执行顺序；`--json` 保留 `declarationOrder`、`dependencies` 与 `executionOrder` 的完整结构。
ordinal 只属于当前 occurrence，不是运行时全局序号；Human 说明顺序只在本生命周期内保证，以及其它 Eval 组能否并发。

before action 还显示求值后的 `changeFrequency`、声明来源、排序理由与 Provider 缓存能力。
Human 将能力写成 `prepared before attempts`、`saved after an attempt` 或 `not supported by this provider`，对应机器值 `run-prepared | attempt-captured | unsupported`。
缓存查询写成 `cache lookup: not checked`，不因计划阶段评估库存；机器字段仍为 `not-probed`。

数值恰为 10、100、1000 时附对应标签；省略时显示 `100 · normal · defaulted`，非法数值在 planning 报错。after 说明排序不适用。Direct Agent 显式显示没有 Sandbox 或 template，而不是省略 Provider 起点。

每个真实 `sandbox.create` 节点还显示 template owner、provider、kind 与 configured locator。`Exact` 只表示逐字复述作者配置的非秘密起点。它不保证 image tag 已固定为 digest、远端资源或 Dockerfile / Compose 内容已冻结，也不代表 BuildKey 或最终实例字节。

内建 locator 字段是闭合集合：`image`、`context`、`file`、`target`、`workspaceService`、`template`、`templateId`、`snapshotId`。远端 URL 的 userinfo、query 与 fragment 会先移除并登记 redaction。Docker image 只有保守的 credential-safe reference（可带标准 `sha256` digest）才显示 `Exact`。URL、非 digest userinfo 或其它不安全语法整项显示 `Opaque`，原字符串不进入输出。E2B template 与 Instabox snapshot ID 也是 Provider 管理的任意字符串，固定显示 `Opaque`。

作者提供的本地 path、`file:` URL 或 Dockerfile file 无法仅凭语法证明不含宿主用户名、私有目录或秘密片段，因此整个 locator 固定显示 `Opaque`，原路径不进入输出。

custom provider / case 也只显示 `Opaque`。build args、env value、credential、stdin 与 custom identity 不进入这个投影。

Human 的结构化字段在统一终端出口把 C0、C1、ESC 与 tab/carriage return 可见化为转义文本；这条规则作用于 panel 标题、metadata、template、owner、locator、label、condition 与 Shell 行。JSON 保留结构化原值，由 JSON string escaping 防止控制序列直接写入终端。
`ACTIVE` 的自由文本采用更严格的短命边界：去掉 VT、ANSI、C0 与 C1，折叠空白，并在已知 secret 脱敏后截到 256 UTF-8 bytes。

`--json` 输出单个 `{ experimentId, evalIds, beforeCachePlan, commandPlan }` 计划对象；单 pair 继续带 `evalId`。它是当前 CLI 版本的即时调试结果，不声明 `format`、`schemaVersion` 或跨版本解码协议。`beforeCachePlan` 按 prefix identity 去重所选 Eval 的消费者，所有节点固定写 `lookup: "not-probed"`，不把静态 planning 冒充库存探测。

同一安装候选的调用方可通过 `niceeval/experiment` 的 `decodeDebugPlanDocument()` 严格解码，见 [Library](../library/README.md#读取-debug-计划)。

该文档不带 dry matrix、reuse、carry 或 Plugin audit 顶层字段。Locator 使用 `_tag: "Exact" | "Redacted" | "Opaque"`。前两种带非空、字段名唯一的 `fields`；`Redacted` 另带只指向已有字段的 `redactions`，`Opaque` 带结构化 `reason`。

真实 `exp` 结束页与机器 terminal envelope 的 `summary.beforeCaches` 从同一份稳定结算读取准备结果。它按本次 Invocation 准备图的唯一节点计数 `total / hit / prepared / degraded / failed`，与[节点终态](../../sandbox/architecture/remote-snapshot-cache.md#run-级节点结算)一一对应；多个 Eval 或 Attempt 消费同一 node 不重复计数，也不与 result reuse、`sandboxReuse` 或 task-build cache 合并。运行中的 activity 仍只是 live 反馈，不承担最终结算。
Invocation 在准备阶段被取消时，`total` 仍是准备图的唯一节点数，四类只计取消前已实际结算的节点；取消前已完成的结算原样保留，不清零。
取消时尚未结算的节点不归入任何一类，也不改记为 `degraded` 或 `failed`；其数量是 `total` 与四类之和的差。人读结束页在差值大于零时写出 `<n> not settled`，机器 envelope 不新增字段。

`--dry=steps` 不执行 Experiment、Plugin、Sandbox 或 Agent 的 before、after、cleanup、test、install 或 finalizer,也不 lookup cache、不创建 Invocation、Run、持久事实、锁、Sandbox 或 build。它会加载 `.env`、求值受信任定义与 Experiment 的 `evals` predicate；Provider planner 也可以读文件、调用只读 CLI、查询 Docker control plane 或远端 API。NiceEval 保证自己不发起资源变更，但不能保证受信任模块求值或远端服务不产生自身副作用、审计日志或缓存。

计划把 Experiment 配置的全部 attempts 都列成候选 dispatch Planned attempt。这不是实际运行保证：正常 `exp` 仍可能因 carry、首过即停、预算、fail-fast 或取消而阻止某个 Planned attempt 启动。`--dry=steps` 只另外接受 `--experiment` 与 `--json`；`--help` 与 `--version` 仍由全局 CLI 处理。

Sandbox reuse lane 的 `id` 只是在同一份计划内关联 Planned attempt 的 opaque digest。调用方不应按格式拆解它；前缀与跨版本值都不稳定，输出也不会展开 digest 输入。

## `niceeval exp accept`

```sh
niceeval exp accept @1K1P0VJAPVJ12
niceeval exp accept @1K1P0VJAPVJ12 --dry
niceeval exp accept @1K1P0VJAPVJ12 @1MEMY3VCQ6B5B
niceeval exp accept --run 8f3d6f62-1d34-4cf3-99c7-84ba3c483706 --dry
niceeval exp accept --run 8f3d6f62-1d34-4cf3-99c7-84ba3c483706
```

`--run` 与 `--to` 同时给出时采用到改名后的 Experiment，校验更严格，见[实验改名](rename.md)。

locator 形态显式采用列出的 Attempt；`--run` 形态以一个 exact source Run 的 expected Planned attempts 作为批量授权范围。
两者互斥。`--run` 只接受一个完整 Run ID，不接受前缀、`latest`、多个 Run、query 或 `--all`。

locator 与 `--run` 两种形式都支持 `--dry`。预览与正式执行运行同一份完整闭合预检，但预览不建立 Invocation 或目标 Run。

计划逐项显示 source Experiment、当前 target、Eval、ordinal、locator 与资格。source Run 必须非空，其 expected membership
中的每个 `(experimentId, evalId, attemptOrdinal)` 都必须属于当前 target，且每个 source 位置都有唯一、可读、终态、合格的
Attempt，整批 Run 才可采用。source 多出已退役成员、缺失 Member 或任一资格失败都阻断整批；
命令不静默取交集。发布的新 Run 只包含 source 涉及的位置，不影响 target 其余未涉及位置的既有结果。
需要审阅后只采用源 Run 内部的部分成员时，改用显式 locator 列表。

accept 对完整授权范围与当前 target 做一次原子预检：它使用 Core combined execution identity、真实 Attempt outcome 加
Assertions 的 Verdict 折叠，以及 Observability 的完整 timing。任一项失败都零业务写入，不能降级成 execution gap。
通过后为关联 Experiment 建立 Run，以 Core reference Member 引用源 Attempt，并以 Core `accepted` action 持久复核路径；执行事实不复制。

跨 identity 遵守[有限规则](../architecture/cache.md#显式采用的资格)。只有源码差异时，`--dry` 列出差异和本次确认摘要。
核实改动仅为等价重构后，在相同的 locator 或 Run 选择上去掉 `--dry` 并传入 `--confirm-source <摘要>`。
题意、评分或实验行为改变时应重跑。其他输入变化无法用这个参数确认。
相同目标下后续运行重验 adopted Member 的见证并持续沿用；当前目标再变时重新判断。

| 错误 | 反馈 |
|---|---|
| `malformed-locator` | 要求规范 `@1` 加 12 个大写 Crockford 字符；不接受空白、大小写折叠或旧 `@UUID` |
| `locator-not-found` | 公开 Run 读取面没有该已发布 Attempt |
| `run-not-found` | 公开 Run 读取面没有 exact source Run |
| `accept-run-not-closed` | 列出 source-only、target-only、missing、duplicate 或 ineligible 成员；整批零写入 |
| `accept-ineligible` | 列出 Verdict、timeout、配置或计划的阻断条件 |
| `duplicate-accept-member` | 指出重复的目标 Planned attempt |

`exp --dry` 若发现同一当前 Experiment 的全部 identity gap 都能由一个完整 source Run 闭合，优先给出可复制的
`niceeval exp accept --run <run-id> --dry`。否则只对合格子集给出逐 locator 预览建议。
默认 `show` 显示当前结果可用性、缺口与旧结果入口，不执行 adoption；用户通过 `exp --dry` 或采用预览审阅具体差异。
被拒绝的候选只显示阻断原因，不给出必然失败的成功采用建议。

动态 query、差异类别和未给 exact Run 或 locator 集合的隐含批量 accept 都不支持。

## 运行中反馈

Runner 从当前进程内的事件流维护 TTY 面板：progress 可以替换，阶段与计数可以更新。持久业务事实只能进入 Core 或 NiceEval 固定的 Attachment；没有通用持久化 writer。

非 TTY Human 将活跃 Attempt 的短 detail 作为纯文本追加到 stdout，每行保留 Experiment、Eval 和从 1 开始的 Attempt 序号。每个 Attempt 最多每秒输出一次变化后的 detail；高频更新合并为最新值，相同阶段与文本不重复输出。
短于采样间隔的 detail 可以省略，已结束 Attempt 不补写历史进度。进度输出重置 30 秒空闲 heartbeat，TTY 继续使用动态面板。

每次 Agent send 开始时，Runner 在当前 Attempt 显示 `user: <message>`。
具备可信增量协议的 Adapter 可以随后用 `tool: <name> <input>`、自述说明（commentary）或其它原生 activity 替换当前 detail。
TTY live 面板在高度允许时展示活跃 Attempt 的自述说明、执行中的工具与实时 token 用量；多 Attempt 并发时合并为单行紧凑展示。若 Attempt 处于同一活动超过 120 秒无更新，面板显示持续等待提示与直连排查建议。
两者都只走 `progress()`，不进入 timeout breadcrumb；退出后才读取到的 transcript 不能回填成实时 detail。

| 信息 | 当前进程 | 已发布 Run 事实 |
|---|---|---|
| counters、active Attempt、短 detail | 更新 | 不单独保存 |
| `progress()` | 合并或丢弃 | 不保存 |
| diagnostic、运行时观测、phase event | 显示 | 只有 NiceEval 已发布 collector 支持的值才进入 Observability |
| assertion、Verdict、usage | 显示摘要 | Core outcome 加固定 Assertions / Observability |
| Invocation 结束 | 显示终态 | API 返回 receipt |

进程退出后不能用后台监看或 session 查询重建这块 live 状态。Session 只保存 terminal Invocation projection；需要长期查看的业务内容必须已经通过 NiceEval 已发布 collector 进入 Attempt immutable closure；第三方任意值不会自动持久化或查询。

### Attempt 阶段

Runner 只投影实际生命周期阶段，Adapter、Sandbox provider 与用户 Hook 不能伪造 phase：

| phase | Human 文案 |
|---|---|
| `sandbox.queue` | waiting for sandbox |
| `sandbox.create` | creating sandbox |
| `sandbox.prepare.*` | preparing sandbox |
| `agent.install` | preparing agent |
| `agent.before` | agent before |
| `eval.run` / `agent.run` | running eval |
| `workspace.diff` | capturing diff |
| `assertions.evaluate` | evaluating assertions |
| `sandbox.cleanup` / `sandbox.stop` | releasing sandbox |

### 声明式 Sandbox step activity

每个声明式 Sandbox step 在执行期间都提供统一的安全 activity。`shell()` 显示作者填写的 command，不显示
`/bin/sh -lc` 包装；`command()` / `exec` 显示 executable 与 argv。`writeText()` / `writeBytes()` 只显示目标路径、
bytes 与 digest，不显示正文；upload / transfer 只显示 digest、目标路径与 bytes，不显示宿主 source path。
checkout locator 去除 userinfo、query 与 fragment，env 只列 keys。

这些 activity 不对 shell 内部做 tracing。短命 progress 可以合并；作者需要稳定观察细粒度进度时，应把长脚本拆成
较小 action，并让每段本身运行得足够久或显式报告 progress。动态 callback 仍只由 `context.progress()` 自述。

### 派发前 Sandbox 准备

Provider-native prepared artifact 是 Run 级的预派发阶段，不属于任何一个 Attempt。依赖它的 Attempt
在 lookup、构建与发布期间保持 `queued`，不占 `maxConcurrency`；Human CLI 必须同时显示一条独立的
Run activity，不能只留下 `0 running · N queued` 让长构建看起来卡死。

TTY activity 从 cache lookup 开始。多个配对共用的准备动作只显示一条，写出一个代表配对、其余配对数和正在等它的 Attempt 数：

```text
running before action install (action 1/2) · local/codex × onboarding and 3 more · instabox · 8 attempts waiting
```

miss 后依次显示当前 action 的 `i/n`、action ID，以及正在创建 prepare Sandbox、执行 action 或发布 artifact；动作还不能开始时，写明在等前一个动作还是空闲的准备名额。elapsed 从整段 activity 开始持续增长，cache hit、成功发布或失败时结束。非 TTY Human 输出把同一组有界 start / progress / end 标签按发生顺序追加到 stdout。

这些标签不进入 Attempt closure；失败仍由 Run diagnostic 与最终错误结果负责。`--json` 用 `prepare` 事件输出同一组事实（见 [`--json`](#--json)），coding agent 不必改用 Human 输出或进入 Provider 才能判断准备是否在推进。

Experiment `before` 与 `after` 显示为 Run 范围活动。其它 Invocation 可以继续创建并发布自己的 Run。执行去重、同一 Experiment 的 dispatch claim 与并发名额由 Coordination 处理；只读命令在固定 cutoff 下读取 Run 与已发布 Attempt。

### 协调等待与恢复

Experiment `maxConcurrency` 只在本 Invocation 内限流，不产生跨 Invocation 的等待或被其它 Invocation 收紧。
跨 Invocation 的 Eval dispatch claim 仍由 ProjectDatabase row 中的 case lock 协调。声明 `sharedState.key` 的 Invocation 在拿到
共享状态租约前不运行 Experiment Hook、不创建 Sandbox，也不持有 Eval lock 或全局并发名额。

它也不占有限 dispatch execution worker 或 Provider lane。

case lock 只由精确 process identity 与 generation fencing 接管：heartbeat、TTL 与“等待太久”均不能取得 authority。
`sharedState` 从不自动接管：等待方不运行 Hook 或创建 Sandbox，也不持有这些执行资源，直到当前 owner 正常释放或操作员完成显式恢复。

健康等待只产生不含 owner token 的 info `state-lease-waiting`，且不进入 durable Run diagnostic。
cleanup-required 的 warning 同样只包含 key 与原因。

heartbeat 是随 owner 活动写入同一 ProjectDatabase 的非权威观察值。暂停 owner 时它可以停止前进，但绝不因超时失权。

`exp recover <experiment>` 补跑被强杀的 Run 留下的 after，必须给出 Experiment。显式 sharedState recovery 使用同一命令，并要求 selector 只匹配一个 Experiment：

```bash
niceeval exp recover <experiment> \
  --recover-shared-state <key> \
  --owner-token <token> \
  --confirm-owner-terminated \
  --confirm-remote-quiesced
```

CLI 先要求 selector 最终只匹配一个 Experiment。它保留不带 token 或确认的只读 owner-evidence inspection。只有 token 与
双确认齐全、即将开始 recovery generation 时，CLI 才检查这个唯一 Experiment 是否声明 `after`。selector 不唯一或
作者 sharedState target 缺少 `after` 都以非零状态结束，当前 active generation 保持不变，不会进入 recovering 或 free。

不带 token 或确认时，该公开入口只显示 key、Experiment、owner token、host、PID、process identity 与当前 exact
token/generation 匹配时的 heartbeat 诊断。这是 owner token 的唯一普通可见面。

若同机 exact process identity 仍活则拒绝；无可靠身份也 fail closed。恢复和正常 release 都只推进 exact owner
generation，错误/旧 token 不会修改 lease，也不能删除恢复后的新 holder。

成功显示 `explicitly recovered sharedState key`；cleanup 失败保留时显示 `state-lease-recovery-required`。

State 自动租约集合使用同一入口，集合由持久化 owner evidence 确定，不能按当前配置重建或只释放一个 key。
纯自动集合只有未登记 after 义务时允许缺少作者 after；混有作者 sharedState 时仍要求 after。
集合 recovery 先调用 Run recovery 对账并关闭非终态 Run，再执行精确 after 义务和整组释放；完整模型见 [租约集合](../data-model.md)。
整组 exact token/generation 一起推进，确认、静默与失败保留规则相同。细则见 [State 恢复](../../state/architecture.md#并发与恢复)。

显式 recovery 没有 NDJSON 或 receipt 形状。带完整 recovery 参数的 `--json` 组合在选择、读取 owner evidence 或
改变 generation 之前以具名错误拒绝；调用方必须改用人读 recovery 流程，不能从 stderr 拼装机器接口。

完整恢复路径见[恢复中断运行留下的协调状态](../use-case/concurrency-resume-interrupted-run.md)。

## 结束反馈与 receipt

TTY 结束反馈显示 Invocation completion、Run ID、终态计数、`RESULTS` 和下一步命令。它不持久化成另一份结果文档。
完整的通过场景见[正常完成输出案例](output/completed-run.md)。

Pass 与 Score 的终态摘要都显示尚未启动的 Attempt 数量；fail-fast 停止派发的 Planned attempt 计为 `not started`，不计为 `skipped`。

结果标题是人类结果摘要，不是 `InvocationReceipt.completion` 的别名。正常发布后的优先级固定为：

1. 有 execution error：`ERRORED`；
2. 有未被满足的结果缺口：`INCOMPLETE`；
3. 纯 Pass：有未通过时 `FAILED`，否则 `PASSED`；
4. 纯 Score：全部正常完成评分时 `SCORED`（含正常 `0` 分与触发显式 gate 归零的 `0` 分）。

Pass 与 Score 混型在 Invocation planning 前拒绝，不进入结束标题折叠。

预算耗尽和无法解释的 `not-dispatched` 是结果缺口；已满足契约的 early exit 不是缺口。受控中断
显示 `INTERRUPTED`，中断提示只说明正在输出部分结果，不声称已经终止或删除未创建的 Sandbox 容器。
Record 发布失败显示 `FAILED TO PUBLISH`，两者不冒充正常结果摘要。标题不替代退出码：
Pass 未通过、execution error、结果缺口、中断和发布失败均保持非零退出；纯 Score 全部完成评分（`SCORED`，包括合法 `0` 分与显式 gate 归零的 `0` 分）以退出码 `0` 结束。

`RESULTS` 以 run configuration 为一个有界 row/block，按 plan 稳定排序。Pass Eval 显示通过读数；Score Eval
按 Eval 分 cell 或续行，显示全部 `scored + complete` Attempts 的最终 `score` 算术平均与 `scored / published`（触发 gate 归零的项以 `0` 计入均值，并在明细标注 `zeroed by gate` 与 `raw`）；partial 只显示已知下界，unavailable 不制造数字。
最多显示五个 Experiment，每个最多五个 Eval；相同的未排名读数与部分得分下界按 `×N` 聚合，最多显示五种。
其余以 `+N more` 指向末尾 `NEXT` 的完整结果入口。

Attempt 已经创建时，断言不通过仍可按稳定失败形态聚合；execution error 不按 phase、code 或 Provider 类型
合并。每个单条目显示这一条 Attempt 自己的断言摘要或安全有界的 `error:`，并紧跟可复制的
`details: niceeval show @<locator>`。同形断言聚合成一个条目时保留 `e.g. @<locator>` 代表项。
`FAILURES` 的 `entries` 表示展示条目数，不表示错误种类数；同形断言可占一个条目，每条执行错误独占一个条目。
超出条目上限时显示 `+N more entries — see NEXT`，不给出不带选择的命令。

沿用的失败与首次运行显示同样的断言原因。摘要另给一行 `Reused failures: N (not run again)`，说明这些失败没有重新执行。
Human 不输出 `publicationCutoff`，也不逐条列出已通过的断言；前者由 `--json` 的 receipt 提供，后者用 `show` 读取。

下一步命令先给终端入口。结束反馈出现在 CI 日志、SSH 会话和 Coding Agent 的输出里，这些读者通常没有浏览器；
`show` 在同一个终端里读取同一份 Inspection result，`view` 作为浏览器入口并列给出，不作为唯一下一步。

错误文本先按既有敏感值 provenance 脱敏、剥除终端控制字符，再按单条摘要预算收口并在送进 panel 前按显示宽度折行；
预算内的安全消息完整保留，不因其中出现 HTTP 状态或大写错误码而删除前文。
“真实错误”指这个不经 renderer 推测或改写的安全消息，不是未经安全处理的原始字节。完整形态见
[Attempt 失败输出案例](output/attempt-failures.md)。

Human 最多显示五个 run configuration block；其余项显示准确省略数。
整条命令只有末尾一个 `NEXT`，最多三行。没有失败时给出代表 Run 的 `show` 与 `view`；其它 Run 用一行
`+N more — niceeval run list --invocation <invocation-id>` 指向完整清单。
有失败时首行是 `rerun: niceeval exp <同一选择> --rerun`，随后是 `show`；第三行在单 Run 时为 `view`，多 Run 时为完整清单。
重跑命令经过 shell 转义，选中的目标不多于原命令。它保留 Experiment、Eval 前缀和 `--tag`，以及 `--attempts`、early exit、`--budget`、`--timeout`、各项并发上限、`--sandbox-before-cache` 与 `--no-pause`。
它不带 `--keep-sandbox`、`--pause-on-failure` 和 `--rerun all`，也不带 `--json`、`--junit`；前三项会保留现场或扩大执行范围。
合法零分必须显示成 `0 score · complete`，不能省略或当成 unavailable。

Attempt 创建前的共享失败另列 `ERRORS`，包括共享任务构建与[派发前 Sandbox 准备](#派发前-sandbox-准备)。Human 显示所属 run configuration、没有启动的 Attempt 数量、
安全有界的真实错误正文与精确下钻命令，不展示 phase key、NiceEval 内部错误码、failure ID 或共享机制名称。

一个准备动作失败会让多个配对不启动，包括不同 Experiment 的配对。根因只报一次，写明受影响的配对数与 Attempt 数，并最多列出八个配对：

```text
Before action "install" failed, so 4 Eval pairs (8 Attempts) did not start: <原因>
```

此时 `NEXT` 首行同样是 `rerun:`。

有界正文同时保留开头与结尾，中间以省略字节数相连；Provider 错误的真正原因通常在长路径之后，只保留前缀会把它截掉。
`exp --json` 在同一时刻输出一条带 run configuration 与同一安全正文的 `diagnostic` 事件；跨 Experiment 共享的准备失败只输出一条，run configuration 取其中一个。

`not-dispatched` 仍是机器 membership，不能替代错误原因；后续 `niceeval show run:<runId>` 与
`niceeval view run:<runId>` 以用户可理解的 Attempt 和错误说明呈现完整上下文。
这组事实复用现有 Run-owned `niceeval.runner-diagnostics` source，在其 attachment 中追加可选的
`affectedSlotIds` 关联，由 Inspection 投影为 `affectedPlannedAttemptIds`。历史 Run 未采集错误或关联时不补造；
没有错误事实时继续只显示 membership。

shared failure identity 只供内部关联同一次物理失败，不是错误码或用户概念。Human 不展示 `n1`、BuildKey、
timing node、failureId 或共享机制名称。Attempt 创建前不存在 locator，不能伪造 Attempt 详情；只有 Run
正式进入 receipt 后，`NEXT` 才显示代表 Run 的两行命令，不能使用尚未发布的 draft Run ID：

```text
show: niceeval show run:<runId>
view: niceeval view run:<runId>
```

没有创建任何 Run 时，`NEXT` 只显示 `No Runs were created for this invocation.`。

共享失败的 Human 摘要以 `error:` 展示安全有界的真实错误正文，并按 panel 显示宽度折行，不能因为原始 stderr
没有换行而在关键信息出现前截断。摘要不增加 `cause:` 包装，也不枚举 `fix:`；Provider 返回的凭据、配额、网络或
宿主运行条件错误必须原样保留其可理解部分，再通过 `NEXT` 的 `show:` 引导下钻。typed Provider error 的公开 `message`
是 Human `error:` 的取值；`cause` 不回退进 Human，其内部保留与持久化仍服从既有错误契约。
完整形态见[共享 Sandbox 构建失败输出案例](output/shared-sandbox-build-failure.md)。

```ts
interface InvocationReceipt {
  readonly invocationId: string;
  readonly createdRunIds: readonly string[];
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly completion: "completed" | "interrupted" | "failed";
  readonly publicationCutoff: string;
}
```

receipt 不复制 locator、Verdict、usage、cost 或 Attempt 计数。需要这些值时，以
`createdRunIds` 构造固定 Inspection request。`publicationCutoff` 的语义见 [Invocation receipt](../architecture/README.md#invocation-receipt-与退出)。

`createdRunIds` 穷尽包含已提交 create transaction 的 Run，不以 Run close 成功为门。
收到 `SIGINT` 时，Runner 保留已发布 Attempt，并把其余 Planned attempt 以
`interrupted-before-publication` 收口。收尾失败仍交付 Run ID；SIGKILL 无 receipt，使用
`niceeval run list --invocation <invocationId>` 找回已创建 Run。

## `--json`

运行反馈使用 NDJSON，由 `event` 或终态 `type: "receipt"` 判别。`exp list`、`--dry` 与 rename 的 JSON 各为单个文档。
`exp --json` 的 `start` 事件及 `--dry --json` 的计划文档按[展示名契约](../../experiment-authoring-display-names/cli.md#json)标记格式和版本。
同一安装候选提供严格解码器。
`niceeval/experiment` 的 `decodeExpStartEvent()` 严格读取首条 `start`，其余进度与 receipt 使用各自的解码器。

`start` 与 `progress` 的 `reused` 是直接沿用的数量，`regraded` 是本次重判的数量，两者都没有启动 Agent。
每个重判的 Eval 在结束时输出一条 `regraded: true` 的 `eval` 事件，给出新 Verdict 与带判分 ID 的 locator；直接沿用的结果不输出 `eval`。
同一 Eval 既有重判又有新执行的 Attempt 时，两者各输出一条。

普通 `exp --json` 输出当前进程的 NDJSON 反馈，最后恰好一条 receipt。显式 sharedState recovery 明确拒绝
`--json`，因为它不建立 Invocation 或 receipt，也没有 NDJSON 形状。完整形态见
[NDJSON 输出案例](output/json-stream.md)。

规划期间发现的问题在 `start` 之后输出。命令在 `start` 之前失败时，已发现的问题仍各输出一次 `warning`，此时没有 `start` 与 receipt，失败原因写入 stderr，并以 [`preflight-failed`](#preflight) 输出到 stdout。
如果 [UserDatabase 预检失败](#user-database-startup-error)，命令只输出启动错误。

末尾 terminal envelope 的 `summary.inputTokens` 与 `summary.outputTokens` 只汇总本次真实执行的 Attempt，不重复计入沿用结果。
输入采用不含缓存读取与缓存写入的互斥 token 桶。普通 Adapter 使用已登记的调用用量；只有全部贡献都完整且对应指标已知时才输出该总量。
任一贡献缺失、部分采集或无效时省略对应字段，不补零、不把已知小计表示为完整总量。完整的零值仍输出为零。
逐调用证据、缓存桶、完整性和 Judge 用量通过 `attempt.usage` 核对。

连续 30 秒没有永久事件时输出单行 `progress` 心跳，只更新全局计数与耗时，不重复倒出庞大的静态数组以节约调用方 token。心跳带 `preparing`：当前正在 lookup、执行或发布的准备图节点数；没有时为 0。

派发前准备的每个节点在开始、换阶段与结算时各输出一行 `prepare` 事件：

- `node`：本 Invocation 内稳定的节点序号。
- `pairings`：依赖它的 `{ experimentId, evalId }`，超过 8 个时截断并给出 `pairingsOmitted`。
- `attempts`：依赖它的全部 Attempt 数，含未列出的配对。
- `action`：`{ index, total, id }`，与 Human activity 的 `i/n` 一致。
- `phase`：`lookup`、`waiting`、`staging`、`action`、`publish`、`settled` 之一。
- `elapsedMs`。
- 结算时另带 `outcome`：`hit`、`published`、`continued`、`degraded` 或 `failed`；后两者附具名原因。

`continued` 表示非发布点执行完毕、staging 交给子节点。命令参数、env 值与 secret 不进入该事件。
Attempt 开始、阶段变化、工具调用或自述说明（commentary）各实时输出一行 `activity`。
事件包含 `experimentId`（如有）、`evalId`、从零开始的 `attempt` 和 `phase`。
工具和自述另带 `detail`，保留 Adapter 报告的正文并移除 Runner 已登记的凭据。

progress 与 diagnostic 形状服务当前 Invocation，不是 Run 事实解码协议。机器调用方以进程退出状态和最后的 receipt 判断命令是否结束，再用 `createdRunIds` 与 `publicationCutoff` 读取业务数据。

CI 用退出状态判断门禁，使用 `--junit` 输出平台注解。JUnit 由临时文件原子替换生成，不成为 Run 或 Attempt 事实 owner。

每个失败或出错的 `testcase` 只有一个 `<failure>` 或 `<error>`，列出导致该结果的每条断言：名称、期望值、实际值、原因与源码位置，取不到的项省略。
文本先移除 XML 1.0 不允许的控制字符，再转义。

JUnit 同时包含本次执行与沿用的 Attempt，`tests`、`failures`、`errors` 与终端总数一致。
沿用的 `testcase` 带 `reused` 与 `source-locator` 两个 property，后者是来源 Attempt 的 locator；本次没有执行它，`time` 为 `0.000`。

## 参数影响

| 类别 | 参数 | 作用 |
|---|---|---|
| 选择 | 位置参数 | 收窄 Experiment 与 Eval |
| 调度 | `--attempts`、`--max-concurrency`、`--budget` | 影响本次派发 |
| timeout | `--timeout` | 进入本次 project-target policy，可能使目标 Planned attempt 形成 gap |
| 采用 | `--rerun` | 进入本次 policy，决定哪些 Verdict 可以形成 reuse |
| 重判 | `--regrade` | 选择自动重判、只重判或全部重新求值 Judge，见[重判参数](../../replayable-grading/cli.md#参数) |
| Sandbox | `--keep-sandbox` | 本次全部目标执行以取得新现场；不改变当前适用性 |
| 输出 | `--json`、`--junit` | 改变交付形式，不改业务事实 |

argv、配置发现或 selector 无法形成 Invocation 时，命令以非零状态输出 `error:`。有限且确定的语法错误可以附
`usage:`，有对应公开说明时可以附 `docs:`；不输出猜测性的 `fix:`。因为尚未建立 `invocationId`，这类错误没有 receipt。

## 相关阅读

- [输出案例索引](output/README.md) —— 每个公开反馈场景的完整 Human 或 JSON 形态。
- [CLI Design](run-feedback.md) —— Human 输出的语言边界、错误呈现与下钻契约。
- [Architecture](../architecture/README.md) —— Invocation、Run、Member 与 Coordination 分工。
- [缓存与携带](../architecture/cache.md) —— carried / accepted 的资格和写入。
- [Run CLI](../../run/cli.md) —— Run list/show/delete/recover 与 locator 下钻。
- [Run Library](../../run/library.md) —— 关闭的高层 Run 读取与生命周期操作。
