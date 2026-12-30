# 静态品味检查 —— CLI 契约

`niceeval lint` 纯静态检查项目里的 Eval、Eval Group、Experiment、配置、本地适配器与引用到的 Docker Compose 文件。
命令只提供英语终端文案，不动态导入用户模块，不写入 `.niceeval/`，也不启动 Sandbox。

## 命令

```sh
niceeval lint [<target>...] [--rule <rule-id>...] [--strict] [--json]
niceeval lint --help
```

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `<target>...` | 位置参数（可选，可多个） | 相对 `cwd` 的文件路径或前缀；省略时扫描全部已发现入口 |
| `--rule <rule-id>` | 字符串（可重复） | 仅运行指定规则；传入未知规则 ID 时在扫描前以退出码 `1` 报错并列出全部可用规则 |
| `--strict` | 布尔 | 将 `warning` 提升为非零退出码 `1` |
| `--json` | 布尔 | 向 stdout 输出单条结构化 JSON 文档，不输出终端样式或颜色 |
| `--help` / `-h` | 布尔 | 输出命令用法与全部内置规则清单，以退出码 `0` 结束 |

## 发现与扫描范围

当 `cwd` 顶层没有 `experiments/`、且 `evals/` 顶层不含直接 Eval 入口但存在 `evals/niceeval.config.ts` 时，命令自动将评估根目录定位为 `evals/`。
所有输出诊断中的 `file` 字段始终相对原始 `cwd`，便于终端与编辑器跳转。

扫描范围固定为：

- 评估根目录下的 `niceeval.config.ts`；
- `evals/` 下全部 `*.eval.ts`、`*.eval.tsx`、`eval.ts`、`eval.tsx` 与 `eval-group.ts`（进入含 `eval.ts` 或 `eval.tsx` 的目录后停止向下递归）；
- `experiments/` 下包含默认导出的 `.ts` 文件（跳过无默认导出的共享辅助模块及 `*.test.ts` / `*.spec.ts` / `*.d.ts`）；
- `evals/`、`adapter/`、`adapters/`、`agents/` 下的本地辅助与适配器 `.ts` / `.tsx` 文件（跳过 `fixtures`、`fixture`、`tests`、`__tests__` 与测试文件）；
- 由 `dockerComposeSandbox({ file })` 静态引用的 Docker Compose YAML 文件。

目录遍历自动跳过所有以 `.` 开头的隐藏目录，以及 `node_modules` 和 `dist`。

## 内置规则

### 错误级规则（`error`）

| 规则 ID | 品味依据 | 检查内容 |
| --- | --- | --- |
| `assertion/unawaited-control` | [T-23](../../taste.md#t-23) | 独立语句调用 `t.require()` 或 `.require()` 却未 `await` |
| `assertion/awaited-non-control` | [T-23](../../taste.md#t-23) | `await` 未链 `.require()` 的同步断言句柄 |
| `assertion/score-eval-dangling-check` | [T-23](../../taste.md#t-23) | `defineScoreEval` 中独立断言语句未写明 `.score()`、`.gate()`、`.require()` 或 `.recordOnly()`，运行时该 Attempt 为 `errored` |
| `assertion/score-in-pass-eval` | [T-23](../../taste.md#t-23) | 在非计分制 `defineEval` 中调用 `.score()` |
| `assertion/constant-check` | [T-9](../../taste.md#t-9) | `*.check(true, ...)` 或 `*.check(false, ...)` 直接检查布尔字面量 |
| `assertion/map-value-is-defined` | [T-9](../../taste.md#t-9) | `mapValue(..., isDefined())` 在 `isDefined()` 看到空值前就被 `mapValue` 截成不可用 |
| `assertion/missing-data-zero-fallback` | [T-9](../../taste.md#t-9) | 对用量、token（含缓存与输入输出 token）或 cost 字段用 `?? 0` 或 `\|\| 0` 掩盖缺失 |
| `assertion/judge-evidence-partial-coverage` | [T-9](../../taste.md#t-9) | Eval 导入声明了 `partial` / `unavailable` 覆盖度的本地适配器后调用 `judge(..., { evidence })` |
| `eval/missing-default-export` | [T-13](../../taste.md#t-13) | Eval 入口文件缺少默认导出 |
| `experiment/mixed-evaluation-kind` | [T-13](../../taste.md#t-13) | `eval-group.ts` 或静态 `evals: [...]` 列表同时选中通过制与计分制 Eval |
| `sandbox/compose-unsafe-config` | [T-10](../../taste.md#t-10) | Compose 服务声明固定 `container_name`，或在同目录存在 `tests/` / `solution.sh` 时挂载 `.` / `./` |
| `security/secret-env-in-prompt-or-layer` | [T-10](../../taste.md#t-10) | 将含 `KEY` / `SECRET` / `TOKEN` / `PASSWORD` 的环境变量插值进 `send`、`defineUser`、`writeText` 或 shell 文本 |
| `eval/unchecked-sandbox-setup` | [T-8](../../taste.md#t-8) | `test(t)` 中独立调用 `t.sandbox.runShell()` / `runCommand()` 却丢弃退出码 |
| `taste/boolean-collapsed-check` | [T-9](../../taste.md#t-9) | 把比较或谓词折叠为布尔（含[局部 `const` 与布尔数组](#先折叠成布尔再检查)）后检查、`defineScoreMatch` 或 `t.score()` 按 `.filter(Boolean).length / length` 折叠，或 `t.score(cond ? 1 : 0)` |

### 警告级规则（`warning`）

| 规则 ID | 品味依据 | 检查内容 |
| --- | --- | --- |
| `assertion/missing-evidence-coercion` | [T-9](../../taste.md#t-9) | `(x?.y ?? 0) === 0` / `<= 0`、`.check(x ?? <非零数>)`、`toolCalls?.some(...) ?? false` 或 `readText().catch(() => "")` |
| `assertion/nullable-equals-expected` | [T-9](../../taste.md#t-9) | 未配 `isDefined()` 且无回退值的 `equals(foo?.bar)` 可空预期值 |
| `assertion/conditional-registration` | [T-7](../../taste.md#t-7) | `test(t)` 中 `if` 登记 `.score()` / `.gate()` 缺少匹配 `else`，或分支静态 `.label()` 不一致 |
| `assertion/dynamic-label` | [T-12](../../taste.md#t-12) | `test(t)` 中 `.label()` 使用三元式或插值运行期表达式（允许顶层/导入只读常量与外层数据集 fanout 回调参数） |
| `assertion/answer-in-prompt` | [T-27](../../taste.md#t-27) | 对某一轮回复的 `includes(...)` 或 `pattern(...)` 检查，用[同一轮的题面](#题面已含答案)就能通过 |
| `assertion/duplicate-label` | [T-12](../../taste.md#t-12) | 同一 Eval 里两个检查的 group 路径与静态 `.label()` [完全相同](#重复的-label) |
| `assertion/dynamic-score-weight` | [T-7](../../taste.md#t-7) | `.score(w)` 或 `t.score(v, { weight: w })` 的权重由条件表达式或条件变量动态决定 |
| `assertion/dynamic-grade-criteria` | [T-11](../../taste.md#t-11) | `.judge()` 或 `.grade()` 的判据使用三元条件动态切换 |
| `eval/no-checks` | [T-13](../../taste.md#t-13) | `test(t)` 里[没有任何检查](#没有任何检查)，跑完就算通过 |
| `config/judge-missing-context-window` | [T-13](../../taste.md#t-13) | 自定义 `baseUrl` 的 `OpenAIProvider(...)` 未显式声明 `contextWindow` |
| `config/non-declarative-env-load` | [T-13](../../taste.md#t-13) | `niceeval.config.ts` 顶层调用 `loadEnvFile()` / `process.loadEnvFile()` |
| `config/hardcoded-remote-url` | [T-13](../../taste.md#t-13) | `niceeval.config.ts` 中 `Remote({ url })` 硬编码非本机地址字面量 |
| `sandbox/compose-fixed-host-port` | [T-11](../../taste.md#t-11) | Compose 服务绑定固定宿主端口 `HOST:CONTAINER`，并发运行时可能冲突 |
| `sandbox/setup-in-test` | [T-36](../../taste.md#t-36) | 首次 `t.send()` 之前在 `test(t)` 内执行 `git clone` 或包管理安装命令 |
| `sandbox/multi-step-setup` | [T-36](../../taste.md#t-36) | 一段准备脚本里有[两个以上慢步骤](#一段脚本里的慢步骤)，应拆成多个 `.before(...)` |
| `sandbox/cache-bypass` | [T-5](../../taste.md#t-5)、[T-13](../../taste.md#t-13) | 在配置、Experiment 或 Eval 源码中[硬编码 `sandboxCache: { before: "bypass" }`](#硬编码绕过-sandbox-缓存) |
| `experiment/duplicate-config` | [T-13](../../taste.md#t-13) | 两个不同 Experiment 规范化后的可执行 AST 完全相同 |
| `experiment/timeout-truncates-eval` | [T-7](../../taste.md#t-7) | Experiment 的静态 `timeoutMs` 小于其选中 Eval 的静态 `timeoutMs` |
| `taste/manual-collection-count` | [T-17](../../taste.md#t-17) | `.check(items.filter(...).length, ...)` 或局部 `.filter()` 计数而非 `countWhere` |
| `taste/constant-subject` | [T-9](../../taste.md#t-9) | `.check()` / `.require()` 的对象是本文件顶层[静态字面量数组](#把期望清单当检查对象)或其 `[...展开]`，检查的是期望清单而非观测值 |
| `taste/redundant-succeeded-label` | [T-23](../../taste.md#t-23) | `*.succeeded()` 链上写复读方法名的 `.label()` |
| `taste/wrapped-definition` | [T-35](../../taste.md#t-35) | 入口默认导出包在自定义工厂函数里，或向 `defineExperiment(...)` 传入工厂调用；[同一个工厂只报一条](#同一个工厂只报一条) |
| `taste/loop-registered-assertions` | [T-37](../../taste.md#t-37) | 在 `for...of`、`for` 或 `.forEach()` 遍历静态数组或静态对象的 `Object.entries()` / `Object.keys()` / `Object.values()` 时登记断言或裁判检查 |
| `taste/manual-waiting-loop` | [T-39](../../taste.md#t-39) | 手写 `status === "waiting"` 分支或在其中调用 `.respond()`；或回答了同一 `test(t)` 从未用 `requireInputRequest` 断言、也未写明 `{ request, optionId }` 的请求 |
| `taste/judge-protocol-in-rubric` | [T-39](../../taste.md#t-39) | `.judge()` 含 `Y/N` 协议词或 0-1 口述打分，或无 `anchors` 的 `.grade()` 含 0-1 口述打分 |
| `taste/judge-truncated-or-filtered-material` | [T-9](../../taste.md#t-9) | 传给 `judge` / `grade` 的材料被 `.slice()` 截断或直接过滤发言与事件集合 |
| `taste/manual-wall-clock-timing` | [T-9](../../taste.md#t-9) | 在 Eval `test()` 内用 `Date.now()` 或 `performance.now()` 手写耗时计算 |
| `taste/manual-git-diff-check` | [T-36](../../taste.md#t-36) | 在 Eval `test()` 内通过 `runShell*` / `runCommand*` 执行 `git status` 或 `git diff` |
| `taste/hidden-assertion-helper` | [T-26](../../taste.md#t-26) | 非 Eval 辅助模块中调用 `.score()`、`.gate()`、`.judge()` 或 `.grade()`，或以 NiceEval Match 调用 `.check(value, match)` / `.require(value, match)`（[判定范围](#辅助模块里登记检查)） |
| `taste/private-store-access` | [T-33](../../taste.md#t-33) | 辅助或适配器模块直接访问 `.niceeval/` 私有存储路径 |
| `taste/dynamic-agent-judge-instructions` | [T-38](../../taste.md#t-38) | `defineJudgeAgent(...)` 构造时向[系统指令插值或拼接动态值](#评审定义的动态-instructions)，或调用 `reviewer(target, { instructions })` 传入不支持的选项 |
| `taste/long-send-prompt` | [T-27](../../taste.md#t-27) | `send()` 静态题面超过 [15 个等效词单位（约 15 个英文词或 30 个中文字）](#过长的-send-题面)，可能把规格书或实现细节写入单轮请求 |
| `taste/non-inline-prompt` | [T-26](../../taste.md#t-26) | `send()` 首参（或 `{ text }`）引用外部导入 prompts 字典或本文件顶层多行/长常量，而非[内联题面](#非内联题面) |
| `taste/multi-eval-in-single-file` | [T-26](../../taste.md#t-26)、[T-35](../../taste.md#t-35) | 单个 Eval 入口文件默认导出[两条以上显式 Eval 声明](#单文件打包多道-eval)的对象或数组字面量 |

### 没有任何检查

没有检查的 Eval 照常运行、照常花钱，结果却与 Agent 做了什么无关：

| 定义 | 跑完时的 Verdict |
| --- | --- |
| `defineEval` | `passed` |
| `defineScoreEval` | `scored`，得分为 0 |

只有抛错、超时，或驱动方法得到[失败 Turn](../eval/library/context.md#失败-turn)，结果才会不同。

`eval/no-checks` 只看直接写在定义里的 `test(t)`。以下情况可能在别处登记检查，不报告：

- 把 `t`、session、Turn 或它们的值传给另一个函数；
- 解构 `t` 或 Turn；
- `test(t)` 调用 `t.skip()`，或用 `throw` 自己报告问题；
- `test` 不是就地写出的函数。

`runShellOrThrow()` 一类准备命令不算检查：它失败时 Attempt 是 `errored`，不是 `failed`。

### 重复的 label

跨 Run 比较判据时，以 group 路径加 label 对齐。两项都相同的检查在结果里分不开，也对不上另一次运行的同一项。

`assertion/duplicate-label` 在第二处报告，并写出第一处的行号。以下情况不算重复：

- 分属 `if` / `else`、三元式、`switch` 或 `try` / `catch` 的不同分支，一次 Attempt 只登记其中一个；
- 前一处所在的 `if` 分支以 `return`、`throw` 或 `t.skip()` 结束，后一处写在它之后；
- `t.group(...)` 或 `.group(...)` 给出的路径不同；
- label 含插值，或只有一处代码在循环里执行多次。

### 题面已含答案

`assertion/answer-in-prompt` 只比较同一轮的题面与回复。照抄题面就能通过的检查，分不清 Agent 是做完了事，还是只重复了请求。

- 检查对象是这一轮的回复：`turn.reply`，或最近一次发送之后的 `t.reply`、`session.reply`。命令输出、文件内容等其它值不检查。
- 预期写成静态字符串或正则字面量才比较。`and(...)` 要求每一项都能由题面满足，`or(...)` 只需一项，`not(...)` 不参与。
- 题面里的插值按未知处理，匹配不跨过插值。
- 前几轮说过的事实不算：先告诉名字、下一轮再问，考的正是记忆。带 `user` 的发送由模拟用户续答，也不比较。

从题面里提取或选择答案的题，改用 `equals(...)` 检查完整回复，或让题面之外的事实决定答案。

### 先折叠成布尔再检查

`taste/boolean-collapsed-check` 默认为 `error` 级，除了直接写在 `.check()` 里的比较，也追踪局部常量、布尔数组、`defineScoreMatch` 与 `t.score()` 里的布尔数组比例折叠：

```ts
const ok = result.exitCode === 0;
t.check(ok, equals(true)); // 失败时只看到 false
```

单值形态：`.check(name, match)` 或 `.require(name, match)` 的 match 是 `equals(true)` 或 `equals(false)`，且 `name` 按词法作用域解析到单标识符 `const`、初始值为以下之一时报告：

- 比较运算（`===`、`<`、`in`、`instanceof` 等）、`!x` 或 `Boolean(x)`；
- `.some()`、`.every()`、`.includes()`、`.startsWith()`、`.endsWith()`、`.test()` 或 `.has()` 调用；
- 至少一侧属于以上形态的 `&&` / `||`。

布尔数组形态：以下三类把多项不变量折成 `boolean[]` 的写法同样报告：

- `.check([...], match)` 或 `.require([...], match)`（含先存进局部未变更 `const` 数组）的数组元素不含非布尔字面量，且至少两项且过半属于上述折叠布尔表达式（含局部折叠常量与单表达式布尔辅助函数），或至少一项且配 `every(equals(true))`、`equals([true, ...])` 等布尔数组 match；
- `defineScoreMatch({ score(v) { ... } })` 中对 `boolean[]` 参数（或未标类型参数）或函数内局部折叠布尔数组执行 `.filter(Boolean).length / length`（含等价真值过滤回调）折叠成比例分；
- `t.score(ratio, { weight })` 将布尔数组或 `boolean[]` 经 `.filter(Boolean).length / length`（含中间常量或空数组三元保护）折算为比例分。

以下不报告：读取字段（`const done = state.done`）、`await` 得到的事实（`await t.sandbox.pathExists(...)`）、`?? false` 回退（归 `assertion/missing-evidence-coercion`）、纯字面量数组 `[true, false]` 配 `equals(...)`、对象/数字/字符串数组、领域对象过滤（如 `refs.filter((r) => r.valid).length / refs.length`），以及被遮蔽或非 `const` 绑定。
把每项独立不变量的观测值分别交给结构化 match，例如 `t.check(result.exitCode, equals(0))`。

### 评审定义的动态 instructions

`taste/dynamic-agent-judge-instructions` 检查 `defineJudgeAgent(...)` 的构造参数以及 `test(t)` 中的 `reviewer(target, options)` 调用：

- `defineJudgeAgent(...)` 的 `instructions`（含字符串简写与对象属性）若使用含运行期表达式的模板字符串、动态 `+` 拼接、条件表达式、函数调用或非静态局部绑定，会把不可信的运行期数据混进系统提示词；
- 调用 `reviewer(target, { instructions })` 时直接报错，提示移除调用点 `instructions` 并改用 `defineJudgeAgent({ instructions })` 与 `options.context`；
- `defineJudgeAgent(...)` 仅引用模块顶层静态常量、导入常量、外层数据集 fanout 参数或本作用域静态局部常量的拼接不报告。

保持 `defineJudgeAgent` 的 `instructions` 为静态文本，把运行期值放进 `reviewer(target, { context })`；确需例外时在调用行或 `instructions` 上一行写 `// niceeval-lint-disable-next-line taste/dynamic-agent-judge-instructions -- <原因>`。

### 把期望清单当检查对象

`taste/constant-subject` 检查 `.check(subject, match(...))` 与 `.require(subject, match(...))` 的对象：

- 解析到本文件模块顶层（含 `export const`）、非空且只含字面量、静态对象或其它此类数组展开的 `const` 数组，例如 `const REQUIRED = ["search", "fetch"] as const`；
- 或展开这类常量得到的数组字面量，例如 `[...REQUIRED]`、`[...REQUIRED, "extra"]`。

这时失败报告里的实际值是期望清单本身，真实观测只藏在 match 的闭包里。
以下不报告：`test(t)` 内的局部数组（常作观测数据的替身）、不含展开的内联数组字面量、文件里对同名数组调用 `push` / `splice` 等变更方法或写入元素、混入非静态元素的展开，以及 match 不是调用表达式的情形。
把观测集合作为对象、期望放进 match，例如 `t.check(calledTools, some(equals("search")))` 或 `countWhere(...)`。

### 辅助模块里登记检查

`taste/hidden-assertion-helper` 只检查扫描范围内的非 Eval 辅助与适配器模块（Eval 入口文件内与题目放在一起的局部函数不报告）：

- `.score()`、`.gate()`、`.judge()`、`.grade()` 调用；
- `.check(value, match)` 与 `.require(value, match)`，且 `match` 是从 `niceeval`、`niceeval/expect` 或 `niceeval/judge` 导入的名字、它的调用，或这些模块命名空间导入上的成员调用。

`schema.check(value, z.string())` 这类第三方同名方法不报告；`defineAdapter` 的 `assertions(...)` 工厂是装配领域断言的指定位置，其中的 `.check(...)` 也不报告。
辅助模块只返回观测值，由各题的 `test(t)` 登记检查。

### 过长的 send 题面

`taste/long-send-prompt` 检查 `test(t)` 中 `send(...)` 的静态题面长度，包括字符串字面量、模板字面量的静态片段、`+` 拼接、单次赋值的顶层或局部 `const` 绑定、静态数组 `.join(...)` 以及 `{ text }` 对象参数。
动态读取的内容（例如 `loadText(...)`、函数返回值或测试集行属性）不统计，也不报告。

计数按真实用户请求的词密度汇总，标点与空白不计入：

- CJK 字符（汉字、假名、谚文）按每 2 字计 1 个词单位向上取整（`Math.ceil(cjk / 2)`）；
- 去除 CJK 字符后的每个连续字母数字词（允许内部含 `'`、`_`、`-`）计为 1。

总数大于 15（约 15 个英文词或 30 个中文字）时在 `send(...)` 调用行报 `warning`。
把环境约定移到 Sandbox 的 `AGENTS.md` 或配置中，把多轮澄清交给 `t.user()`；若某道题确需较长题面，可在上一行写 `// niceeval-lint-disable-next-line taste/long-send-prompt -- <原因>` 显式抑制。

### 非内联题面

`taste/non-inline-prompt` 检查 `test(t)` 中 `t.send(arg)` / `session.send(arg)` 首参（以及 `{ text: arg }` 形态）是否把题面抽离调用处：

- 引用外部导入模块的 prompts 字典成员（如 `PROMPTS[key]`、`prompts.caseA`），或经由局部/顶层 `const` 别名间接引用此类外部字典；
- 引用本文件顶层多行或超过 15 单位的静态字符串/拼接/数组 `.join(...)` 常量（如 `const PROMPT = ...`）。

以下合法数据驱动与共享写法自动豁免：

- 通过 `loadJson`、`loadYaml` 或 `loadText` 加载的数据源及其派生属性；
- 外层 `.map((row) => defineEval(...))` / `Object.fromEntries(...map(...))` 数据集 fanout 中的 `row.*`；
- 极短（≤15 单位）单行常量，或在多个 `defineEval` / 多次 `send()` 中明确复用的极短（≤15 单位）共享常量。

直接将题面内联在 `t.send("...")` 调用处；确需保留外部字典或顶层常量时，在上一行写 `// niceeval-lint-disable-next-line taste/non-inline-prompt -- <原因>`。

### 单文件打包多道 Eval

`taste/multi-eval-in-single-file` 检查单个 `.eval.ts` / `.eval.tsx`（含文件夹入口 `eval.ts` / `eval.tsx`）的默认导出是否将两条以上显式 `defineEval(...)` 或 `defineScoreEval(...)` 声明打包进对象字面量或数组字面量，包括将本文件顶层多个 `const a = defineEval(...)` 组合成 `export default { a, b }` 或 `export default [a, b]`。

数据驱动 fanout（如 `loadJson` / `loadYaml` 驱动的 `.map(...)` 或 `Object.fromEntries(...map(...))` 单模板展开）自动豁免。
独立场景按目录一题一文件拆分为 `evals/<suite>/<case>.eval.ts`；若确需同文件组织，在默认导出上一行写 `// niceeval-lint-disable-next-line taste/multi-eval-in-single-file -- <原因>`。

### 硬编码绕过 Sandbox 缓存

`sandbox/cache-bypass` 检查 `niceeval.config.ts`、`experiments/*.ts`、`eval-group.ts` 与 `evals/**/*.eval.ts` 源码中硬编码的 `sandboxCache: { before: "bypass" }`，包括通过 `const` 对象变量或字符串常量间接拼出的等价字面量。

`sandboxCache: { before: "use" }` 以及依赖环境变量的条件表达式不报告。
临时排障或验证冷启动时，在命令行传入 `--sandbox-before-cache bypass`，不要把 `bypass` 签入源码；若某份实验专门用于长期测量冷启动，可在 `sandboxCache` 属性上一行写 `// niceeval-lint-disable-next-line sandbox/cache-bypass -- <原因>`。

### 一段脚本里的慢步骤

`sandbox/multi-step-setup` 检查 `niceeval/sandbox` 的 `shell(...)`，以及直接传给 `.before(...)` 的函数里的 `runShell()` 与 `runShellOrThrow()`。
`test(t)` 里的命令不检查。

它只数值得单独缓存的慢步骤，数到两个就报告：

- 安装依赖或系统软件包，例如 `npm ci`、`uv pip install`、`apt-get install`、`cargo install`；
- 用管道执行远程安装脚本，例如 `curl … | sh`；
- 克隆仓库；
- 构建，例如 `pnpm run build`、`cargo build`、`docker build`、`make`。

不按行数或命令数判断。下载、校验、解压、安装同一个工具常有十来行，却只是一步，拆开反而要在步骤之间传递临时目录。
两个慢步骤已经有代价：改动或失败发生在后一步时，前一步也要重做。

以下内容不计入：

- heredoc 与引号里的文字，例如内嵌的 Python、Node 脚本或 Dockerfile；
- `a || b` 里的备选命令，两者合计一步；
- 不同包管理器各装一次系统软件包，合计一步。

### 同一个工厂只报一条

`taste/wrapped-definition` 按工厂函数合并：多个入口文件调用同一个工厂时，只在按路径排序的第一个文件报一条，说明里写出其它文件数。
两个文件从同一模块导入同名函数，才算同一个工厂；各自文件内声明的同名函数分别报告。

抑制注释只排除它所在的文件。第一个文件写了抑制注释后，诊断移到下一个未抑制的文件，其它文件数不计入已抑制的文件。

## 抑制注释

规则诊断可通过标准注释按行或按文件抑制：

- `// niceeval-lint-disable-next-line`：抑制下一行全部规则。
- `// niceeval-lint-disable-next-line <rule-id> [<rule-id>...] [-- <原因>]`：仅抑制下一行指定规则（空格或逗号分隔），`--` 后可附抑制原因。
- `// niceeval-lint-disable-file` 或 `// niceeval-lint-disable-file <rule-id>... [-- <原因>]`：抑制整份文件的全部或指定规则。

TypeScript 注释只从语法注释节点读取，字符串字面量内的同名文本不生效。
Compose YAML 支持同语法的 `#` 注释，或在引用 `dockerComposeSandbox(...)` 的 TypeScript 调用行抑制。

## 输出

### 人读输出

无诊断时输出一行摘要，说明扫描文件数与规则数，例如：

```text
Lint clean: 18 files scanned, 48 rules checked, 0 errors, 0 warnings.
```

存在诊断时按文件分组显示每条诊断的位置、严重度、规则 ID、说明与修改建议，末尾给出汇总（[T-41](../../taste.md#t-41)）：

```text
evals/dev/sample.eval.ts
  12:5  error    assertion/unawaited-control  .require() is not awaited.
                 Suggestion: Add await before this call so a failing prerequisite stops execution immediately.
  18:5  warning  taste/manual-collection-count  Avoid computing .filter(...).length inside .check().
                 Suggestion: Use countWhere(...) or filterWhere(...) from niceeval/expect so incomplete collections preserve unavailable diagnostics.

Lint summary: 1 files scanned, 1 errors, 1 warnings.
```

### `--json` 输出

`--json` 输出单个 JSON 对象，不带协议名或版本号字段（[T-40](../../taste.md#t-40)）：

```json
{
  "filesScanned": 1,
  "rulesRun": ["assertion/unawaited-control", "taste/manual-collection-count"],
  "summary": { "errors": 1, "warnings": 1 },
  "diagnostics": [
    {
      "ruleId": "assertion/unawaited-control",
      "severity": "error",
      "file": "evals/dev/sample.eval.ts",
      "line": 12,
      "column": 5,
      "message": ".require() is not awaited.",
      "suggestion": "Add await before this call so a failing prerequisite stops execution immediately.",
      "tasteRef": "T-23"
    }
  ]
}
```

`diagnostics` 固定按 `(file, line, column, ruleId)` 升序排列。

## 退出码与错误

| 退出码 | 条件 |
| ---: | --- |
| `0` | 扫描完成且 `errors === 0`，且未启用 `--strict` 或 `warnings === 0` |
| `1` | 存在任意 `error`；或启用 `--strict` 且存在任意 `warning`；或存在无效选项、未知 `--rule`、不可读目录或目标零命中 |

| 具名错误 | 触发条件 |
| --- | --- |
| 未知选项 | 传入 `lint` 选项表之外的 flag；在读取任何文件前失败 |
| 未知 `--rule` | `--rule` 指定了内置规则表之外的 ID；stderr 列出全部合法规则 ID |
| 目标零命中 | 显式传入 `<target>` 但没有任何文件匹配；stderr 指出未命中的目标 |

当单个文件存在语法错误无法由 `oxc-parser` 解析时，命令将该文件报告为 `lint/parse-error`（`error` 级诊断，带精确行列），并继续扫描其余文件。
