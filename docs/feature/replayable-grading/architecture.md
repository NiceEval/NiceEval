# 可重评分 Eval —— 架构

Experiment Host 拥有两种身份的比较与处理选择。Runner 拥有交互记录与重放。Assertions 拥有判分事实。
Run Core 拥有执行与判分的发布，表结构见[结果库](../result-retention/data-model.md)。

## 为什么以重放为准

`test(t)` 把消息与断言写在同一个函数中，后一轮消息可以取决于前一轮结果。静态分析无法把任意函数切成执行和判分两半。

| 做法 | 结论 |
| --- | --- |
| 重放 `test(t)`，逐次核对交互 | 采用。现有写法不变，执行是否相同由事实核对 |
| 作者把 Eval 拆成执行函数与判分函数 | 不采用。每个 Eval 都要改写，判分函数读取外部状态时仍会出错 |
| 只重判能证明只读封存材料的断言 | 不采用。断言的输入由任意代码算出，新旧断言之间也没有可靠对应 |

源码完全相同时不需要重放。此时只有 Judge 部分变化，直接用封存材料[重新求值 Judge](#只重新求值-judge)。

## 两种身份

每个目标位置有两份摘要，在同一次规划中算出：

| 输入 | 执行身份 | 判分身份 |
| --- | --- | --- |
| Adapter、模型、reasoning effort、flags、Agent 安装 | 是 | |
| Sandbox 计划、Fixture、Plugin、Experiment 模块图 | 是 | |
| Eval ID、Eval Group，以及 Eval 定义中 `test` 以外会影响执行或采集的字段 | 是 | |
| 模拟用户行为，以及使用模拟用户的 Eval 中生成其回复的 Judge 模型配置 | 是 | |
| Eval 源码写明的上传文件与目录的内容，以及 Eval 所用的 npm 包 | 是 | 是 |
| Eval 源码图、tags 与 metadata | | 是 |
| Eval 的 loader 数据、criteria、private 文件 | | 是 |
| Judge 模型、Provider、超时与普通 Judge、Agent Judge 行为 | | 是 |
| 评估算法与 Faithfulness 行为 | | 是 |

Eval 源码与 loader 数据也会影响执行。重放逐次核对消息、上传内容与命令，因此影响执行的变化会表现为交互不一致。
上传内容与 npm 包另外直接进入执行身份：它们改变后重放必然不成立，而[重新求值 Judge](#只重新求值-judge)不会核对它们。

源码图不再进入执行身份，所以 `diff` 与 workspaceAccess 等字段必须逐项写入执行身份。
tags 与 metadata 只供 Experiment 的 `evals` 选题函数读取，Adapter、生命周期函数与 `t` 都得不到它们，因此按值写入判分身份。
新增的 Eval 字段或行为计数没有声明归属时，默认进入执行身份。超时仍按现有规则单独判断。

Eval 或 Eval Group 带有不透明的生命周期函数时，重放看不到函数内部的变化。
此时执行身份额外包含完整的 Eval 源码图，源码变化直接重跑。由受管 action 组成的 Sandbox layer 已有内容身份，不受此限。

## 处理选择

来源位置先按[现有规则](../experiments/architecture/cache.md#project-targetv2-的-source-barrier)选出，再依次判断：

1. 执行身份不同、执行没有完成，或执行时长不合格：`run`。
2. 两种身份都相同，判分完整：`reuse`。Verdict 为 `skipped` 的判分不算完整。
3. 源码与数据相同，且当前 Verdict 为 `skipped`：`run`。
4. 差异只在 Judge，或 Judge 没有给出结果：重新求值 Judge，标为 `regrade`。
   “只在 Judge”由摘要判断：判分身份去掉 Judge 所属输入后的摘要 `gradingExceptJudge` 与原执行记录的相等。具名差异列表不作为依据。
5. 源码、数据或评估算法不同：满足[能否重放](#能否重放)的条件时标为 `regrade`，否则 `run`。

判分出错不影响执行是否合格。执行自身的 `errored`、`cancelled` 与 `interrupted` 不能重判。

## 交互记录 {#interaction-log}

`niceeval.interaction-log` 是 Attempt 的固定 family，与执行一起封存。它按开始次序保存每次交互的种类、参数、结果与起止次序。

| 交互 | 种类 | 重放时的核对 |
| --- | --- | --- |
| `newSession`、`send`、`sendFile`、`respond`、`respondAll` | 推进 | Session、文本、附件摘要、回答与选项都相同 |
| 模拟用户的一次回复 | 推进 | Session、所回复的 Turn、用户定义、模型配置、用户句柄与该句柄的第几次回复都相同 |
| `runCommand`、`runShell` 及其 `OrThrow` 形式 | 推进 | 命令、参数、cwd、用户、环境变量与超时都相同 |
| `writeText`、`writeBytes`、`upload*` | 推进 | 目标路径、文件树、权限与内容摘要都相同 |
| `readText`、`readBytes`、`pathExists`、`workdir` | 读取 | 同一推进位置曾对同一路径做过同种读取 |
| `elapsedMs` | 读取 | 同一推进位置的读取次数相同，按次序返回原值 |
| Agent Judge 会话 | 读取；其后还有交互时为推进 | 定义、模型、材料与推进位置都相同，且结果完整 |
| `startCommand`、`startShell`、`download*`；带输出回调或非 `t.signal` 信号的命令 | 不可重放 | 出现即重跑 |

推进类交互必须与记录逐项相同，数量也相同。除 `elapsedMs` 外，读取类交互可以减少、重复或在同一推进位置内换序，不能新增。
`elapsedMs` 取自调用时刻，增减读取会使其余读取得到别处的时间，因此次数必须相同。

模拟用户的回复由模型生成，重放不再生成，所以核对产生回复的输入，不核对回复文本。同一用户句柄保留此前的对话，次序因此计入核对。
用户定义是 `instructions` 与 `timeoutMs`。`maxReplies` 不影响回复内容，所以不核对；改变它使回复增多或减少时，重放会因交互缺少记录或没有消费而重跑。

模拟用户使用 Judge 的模型配置，因此使用它的 Eval 把这份配置同时计入两种身份。它包括 Provider、端点、模型与生成限制，不含凭据和 Judge 超时。

自定义请求头只计入 `headers` 与 `headersEnv` 的名称，以及 `headersEnv` 引用的环境变量名；`headers` 的值可能是凭据，不计入。
交互记录中的模型配置摘要另外计入实际生效的上下文窗口，它决定何时压缩对话。

这类 Eval 更换 Judge 模型后直接重跑，因为只重新求值 Judge 不会运行 `test(t)`，发现不了对话本应不同。
源码扫描漏掉这项使用时，以交互记录为准：记录中有模拟用户的回复，且其模型配置摘要与当前配置不同，也直接重跑。
Agent Judge 可以写 Sandbox。它开始后还有任何其它交互时，删去它可能改变后续结果，所以按推进类核对；另一个 Agent Judge 也算其它交互。

以下情形不能确定交互当时的状态，该 Attempt 不可重放：

- 推进类交互与 `workdir` 以外的任何其它交互在时间上重叠。双方都是 Agent Judge 时原因是 `agent-judges-overlapped`，因此同时进行多个 Agent Judge 的 Eval 总是重跑；其余是 `interaction-overlapped`；
- 有轮次尚未返回时，`test(t)` 读取了会话事实或用量，或调用了判断它们的方法，包括事先从对象上取出的方法；
- 同一推进位置的同一读取得到不同结果，`elapsedMs` 除外。

记录在 `test(t)` 结束时关闭。`onCleanup` 回调中的操作不属于记录，也不影响能否重放。
`test(t)` 没有结束，例如超时或准备失败时，记录视为不完整。

命令结果保存完整 stdout、stderr 与退出码；Turn 保存完整事件、`data`、状态、用量与证据覆盖，以及被重试取代的每次 Agent 调用的事件。
Turn 在 Adapter 返回或抛出发送错误时取一份快照，Adapter 之后修改自己的对象不影响作者与记录。
记录在作者得到 Turn 之前编码，因此作者可以原地修改 `turn.data`，记录仍是原值。`data` 没有精确的 JSON 形式时，作者得到原对象，该 Attempt 不可重放。
被重试取代的调用，其事件或用量没有精确的 JSON 形式时，该 Attempt 同样不可重放。

`niceeval.agent-turns` 只保存摘要，`niceeval.sandbox-commands` 会去除控制字符，两者都不能代替交互记录。

环境变量保存名称与值的摘要。值中含有命令执行前已登记的敏感值时只保存名称，并标为 `redacted`；重放时该值也必须已登记。
值在命令执行后才登记时，整份记录不可重放。其它内容按[现有规则](../run/architecture/observability-attachments.md)脱敏。
两个都已登记的环境变量互换值后，名称与标记不变，重放无法察觉这一变化。

写入与上传的内容、发给 Agent 的附件、模拟用户的 `instructions` 和 Agent Judge 的材料只保存摘要，而短密文的摘要可以被猜出。
因此内容含有已登记的敏感值时，整份记录不可重放，不论登记在操作之前还是之后，原因是 `recording-incomplete` 的 `redacted`。
上传的源文件不留在内存里：上传后又有新的登记时，封存前重新读取源文件；源文件已改变或不存在时按含有敏感值处理。
只检查文件的原始字节，压缩或编码后的内容需要分别登记。静态上传在计划时计入身份的内容摘要早于登记，不受此规则保护，不要把凭据放进这样的文件。

命令的 `sensitiveValues` 不保存也不核对，因为短密文的摘要可以被猜出；重放仍用它们为新判分脱敏。

交互抛出的错误中，以下两种可以重放：

- `SandboxCommandExitError`，由保存的命令结果重建；
- `readText` 或 `readBytes` 读取不存在的文件。记录保存错误的 `name`、`message` 与 `code`，重放时抛出有同样三项的 `Error`。
  各 Provider 的错误不同，所以读取失败后再查一次该路径是否存在。
  其它属性与错误类型不保存：`test(t)` 按 `instanceof` 或 `statusCode` 等分支时，重放可能走另一分支。

`test(t)` 捕获了其它交互错误时，记录视为不完整。
任何一项因脱敏、采集失败或存储限制而与真实值不同时，整份记录标为不可重放。
出现第一个原因后不再采集参数和结果，并释放已保留的内容，所以列出的原因不一定完整。
不可重放的记录只保存交互的种类、次序、源码位置与原因，不保存参数和结果。模拟用户的回复另外保留模型配置的摘要，供不重放时判断是否必须重跑。

记录带有采集行为的版本，与源码检查的版本分开。修正会使记录与真实交互不同的采集错误时提升它，其它版本的记录不再可重放，原因是 `recording-incomplete`。

命令输出同时完整保存在交互记录与 `niceeval.sandbox-commands` 中，因此输出多的命令大约占用两份空间。

记录超出存储限制或无法编码时，Attempt 的结果不变，只是不能重放。发布后立即释放内存中的记录。
为检查敏感值而留在内存中的写入内容与附件计入同一限制。
`run export --public` 不导出交互记录，因为它含完整对话与命令输出；普通 `run export` 保留它。

## 能否重放

以下条件必须全部成立。条件一与条件二在执行时和重放前各检查一次，两次都通过才能重放。
执行时的结论无论是否通过，都与检查器的行为版本一起随交互记录封存；每个不通过的原因带有相对项目根的路径与行号。
没有结论，或结论来自另一个行为版本时，原因是 `recording-incomplete`，必须重跑。

1. **源码封闭。** `test(t)` [能到达的代码](#test-reach)只能使用纯 ECMAScript 内建对象。
   可使用的外部模块限于 NiceEval 作者入口，以及 `node:assert`、`node:path`、`node:url`、`node:util`、`node:buffer`
   和 `node:crypto` 的 `createHash`。
   时间、随机数、网络、进程、定时器、`globalThis`、动态求值与其它 package 都使源码不封闭。
   `Date.parse` 只接受写明时区的字面量，例如 `2026-01-01T00:00:00Z`，以及按标准表示 UTC 的 `2026-01-01`。
   计算得出的属性名只能用来读取由字面量组成的 `const` 数据，不能用来调用或赋值。
2. **不与 Agent 共享可变状态。** Eval 与 Experiment 或 Adapter 共用的模块中，`test(t)` 能到达的顶层声明只能是函数、类型、
   原始字面量常量，或冻结的字面量。冻结的字面量要求其中每个数组和对象都各自写在 `Object.freeze(...)` 里；`as const` 不冻结。
   Agent 一侧的模块取自 Experiment 与 `niceeval.config.ts` 的模块图。任一模块图不完整时视为共享，重跑。
   第三方 package 在运行时自行加载的项目文件不在检查范围内。
   经 `agent.defineEval` 取得业务对象的 Eval 不可重放，因为业务对象随原执行结束。
   同进程会加载项目的全部 Eval。含可变状态的模块若同时被另一个不封闭的 Eval 或 Eval Group 加载，本 Eval 也不封闭，
   因为原判分可能受它影响。改写 JavaScript 内建对象不在检查范围内。
3. **交互记录完整。** 没有不可重放的交互与上述不确定情形，也没有在 `test(t)` 结束时仍未返回的交互。
4. **重放一致。** 全部交互按上表核对通过，`test(t)` 正常结束或由断言停止。
5. **材料足够。** 新断言或 `test(t)` 读取的用量、工作区变化或访问证据在原执行中已完整采集。

每个不通过的原因都写明建议的写法。封闭检查使用允许清单，不认识的名称视为不封闭。它防止无意读取外部状态，不防御刻意绕过检查的代码。
以前接受的源码会变成拒绝时，检查器的行为版本加一；接受更多源码或只改说明文字时不变。
作者没有豁免开关：错误的声明会产生错误分数，多跑一次只多花一次费用。

### `test(t)` 能到达的代码 {#test-reach}

判分只受 `test(t)` 能到达的代码影响。它包括 `test(t)` 本身、它用到的每个顶层声明，以及这些声明再用到的声明。
用到一个声明就算用到它的全部内容：常量的初始化、函数体、闭包、类的静态成员与 getter。
因此常量初始化时读了环境或时间，而 `test(t)` 用到这个常量时，仍须重跑。

其余代码分两种：

- 模块加载时会运行的代码，例如 `sandbox` 字段的值和它调用的函数。它可以读取环境变量、时间、本地文件与主机信息。
  它不能写文件、联网、启动进程、动态加载模块，也不能改变共享变量。
- 没有被任何声明用到的函数。它不会运行，因此不检查。

到达关系按名称计算，不能确定时算作能到达：

- 整个模块被当作对象使用，或导出的名称找不到时，该模块的全部声明都算能到达；
- 顶层语句与它用到的声明都算能到达；
- 参与产生默认导出的代码决定运行哪个 Eval，因此都算能到达，例如选择 Eval 的条件、下标与函数。
  只有 `defineEval` 调用中下表所列字段的值除外，前提是该 Eval 只经常量、条件分支、数组、对象或展开到达导出，中途没有被读取；
- 项目模块再导出的外部名称按使用它的代码检查。再导出整个外部模块或它的默认对象时视为不封闭；
- `defineEval` 写在函数里、换了名称或没有直接得到对象字面量时，相关函数及其调用者都算能到达；
- 除下表列出的字段外，`defineEval` 的其它字段、展开和计算得出的字段名都算能到达。

第一种代码的读取结果不进入判分，但会影响执行，所以只有身份或时长限制已经按值比较的字段可以使用它：

| 字段 | 比较处 | 可以读取主机 |
| --- | --- | --- |
| `sandbox` | 执行身份的 Sandbox 计划。镜像、构建参数、环境变量、资源、命令、写入内容与上传内容都按值或摘要计入 | 是 |
| `sandbox` 中稍后运行的函数，例如 `defineSandboxCommand` 的回调 | 身份只知道有函数，不知道它读了什么 | 否；这个 Eval 的全部字段都不能读取主机 |
| `sandbox` 的 `credentialEnv` | 只计入名称与 `revision` | 否 |
| `diff`、`workspaceAccess` | 执行身份，按值 | 是 |
| `tags`、`metadata` | 判分身份，按值；执行与 `t` 都得不到它们 | 是 |
| `judge` | 判分身份，按值；使用模拟用户时也计入执行身份 | 是 |
| `judge` 的 `apiKey` 与 `headers` 的值 | 只计入凭据种类与请求头名称 | 否 |
| `timeoutMs` | 不进入身份，单独按执行时长判断 | 是 |
| `description` | 不进入身份 | 否 |
| `plugins` | 可以带有稍后运行的函数 | 否 |

已知限制：检查按源码中的名称识别 `apiKey`、`headers` 与 `credentialEnv`。
Judge 的请求头来自 `JSON.parse` 的结果，或写在计算得出的键名下时，检查认不出它，判分身份也只含请求头名称。
这时改变请求头的值不会触发重判或重跑。请求头会影响 Judge 的回答时，把它直接写成 `headers` 的字面量。

## 重放

执行与重判使用同一份判分实现：同一个 Assertions runtime、Judge 求值器、失败 Turn 规则与 Verdict 折叠。
两者只在 Agent 与 Sandbox 端口不同，执行连接真实资源，重判连接交互记录。判分代码不能得知自己是否处于重判。
因此源码与数据未变时，重放得到的断言与 Verdict 与原执行逐项相同。

每次重放使用新的模块实例。`t.model`、`t.flags`、`t.main` 的只读会话成员与工作区变化都来自封存事实。
重放重新登记全部断言，每条都得到新的 `entryId`，不保留原值。

并行读取按原记录的结束次序返回结果，因此 `Promise.all` 中按完成次序收集的代码得到相同的数组。
等待 Judge 结果时另有读取或另一项 Judge 等待尚未返回，它们的完成次序没有记录，原因是 `interaction-overlapped`，必须重跑。

`progress`、`log` 与 `diagnostic` 不产生输出；`onCleanup` 回调不执行，因为原执行已经收尾。

断言停止使后续消息不再发送时，剩余的推进类交互没有被消费，结果是 `interaction-missing`，必须重跑。
原执行因断言提前停止，而新判据允许继续时，新的消息没有记录，同样必须重跑。

重放在得出不一致时立即停止，不发布判分。已发生的 Judge 费用计入 `--budget`，但不写入 Run，命令只[报告金额](#调度)；随后该位置按 `run` 处理。

## 只重新求值 Judge

源码与数据相同时，Host 从旧判分读取 Judge entry 的封存材料，不运行 `test(t)`。其余 entry 原样复制。
全部 entry 保留原 `entryId`，包括重新求值的 Judge，因此两份判分可以逐条对应。
它适用于不封闭的 Eval，所以 Judge 故障恢复不依赖重放条件。
`defineJudge` 的 0 或 1 与 `defineGrade` 的连续刻度使用相同规则。

以下 entry 改走重放；不能重放时重跑：

- 作者代码等待过它的结果，结果可能影响了后续消息。判分条目的 `control` 不是 `none` 即表示等待过；
- 它由作者自定义的评分回调求值；
- 它的封存材料经过脱敏。

Judge 审计用两个可选字段说明封存材料：`redacted` 表示定义或材料经过脱敏，不能用于重新求值；
`conversations` 列出材料中可以按模型上限裁剪的对话位置，其余内容不得裁剪。

Agent Judge 只能沿用相同定义的完整结果。定义变化或上次失败时需要原 Sandbox，因此重跑。

## 判分

一份判分包含全部 Assertion entry、Note、Judge 用量、Verdict 所需事实，以及下列来源：

```ts
interface GradingDocument {
  readonly gradingId: string;
  readonly attempt: { readonly originRunId: string; readonly attemptId: string };
  readonly gradingIdentityDigest: string;
  readonly cause: "executed" | "replayed" | "judge-only";
  /** 重判时必有，指向被比较的上一份判分。 */
  readonly baseGradingId?: string;
  /** 本次判分中 `t.skip(reason)` 的脱敏原因。 */
  readonly explicitSkipReason?: string;
  /** 原因超过诊断文本预算而被裁剪时为 true。 */
  readonly skipReasonTruncated?: true;
}
```

重放时，Judge 的定义、模型、行为与材料摘要都和上一份判分相同，且上次结果完整，就复制原结果及其审计，并注明来自哪份判分。
这样修改一条判据不会重新抽取其它 Judge 的随机结果，也不会重复付费。只改阈值或分值不调用 Judge。

作者自定义的评分回调在重放时重新运行，不复制整条旧结果。回调中定义、模型、行为与材料都相同且已完成的 Judge 调用，沿用原调用的结果。

Verdict 折叠采用当前判分的显式 skip，不采用另一份判分的。

原执行因 `t.skip()` 提前结束时按普通规则重放，以下三点共同防止错误分数：

- 新源码需要 skip 之后的交互时，记录中没有它，因此重跑；新源码在更早处 skip 时，剩余交互没有被消费，同样重跑；
- 工作区变化在 skip 时照常采集，新源码的断言可以使用。采集不完整而断言需要它时，材料不足，因此重跑；
- 工作区访问越界，或必需的访问证据不完整，本应使执行 `errored`，skip 会使这类收尾错误不生效。
  执行仍要检查它们；存在任一项时，交互记录标为不可重放，原因是 `recording-incomplete`。

重放后仍为 `skipped` 的判分照常发布，但不能沿用，下一次 `exp` 仍按缺口处理该位置。

判分写入后不可修改。新判分不删除、不覆盖旧判分，也不改变旧 Run 中的 Verdict。

## 当前判分的选择

Planned attempt binding 同时引用 Attempt 与一份判分。历史 Run 永远显示它自己绑定的判分。
重判由新的 Run 发布，新 binding 的 action 是 `regraded`，引用原 Attempt 和新判分。

当前结果继续使用来源规则选出的 binding，不在多份判分中按时间或分数挑选。
两种身份相同而 action 为 `regraded` 的结果，后续按 `reuse` 沿用。

新判分与 binding 在同一事务发布，取得同一个 revision。事务前中断时，旧结果不变，未发布判分由恢复清除。

## 调度

`exp` 先完成重判，再派发 Agent。`earlyExit`、预算与缺口都以新判分计算。
重判使用 Judge 并发限制，不占用 Agent 或 Sandbox 名额。

重判的 Judge 费用计入该 Experiment 的 `--budget`，并在派发 Agent 前累计。到达上限后不再开始新的重判或执行，剩余位置记为 `budget-exhausted`。
已经开始的重判完成后照常发布。Judge 调用没有价格时发出 `budget-unenforceable` 警告，与 Agent 用量的规则相同。

没有发布的重判不在 Run 中留下 Judge 用量，原因可以是重放不成立或用户中断。命令为每个 Experiment 输出一条 `regrade-judge-cost-unsaved` 警告，
写明涉及的判分数与合计金额。有调用没有已知价格时写 `at least`，全部未知时写 `an unknown amount`。进程被 SIGKILL 终止时没有这条输出。

重判没有得到结果的位置不遮蔽更早的执行，下次运行仍可沿用或重判它，见 [source barrier](../experiments/architecture/cache.md#project-targetv2-的-source-barrier)。

Judge 仍不可用时，新判分如实保存 unavailable 或 errored，位置保持缺口。下次运行再次只求值失败的 Judge。
同一 Invocation 不因此启动 Agent。
