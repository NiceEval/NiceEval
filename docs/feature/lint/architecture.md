# 静态品味检查 —— 内部架构

`lint` 功能与目录名保持一致（[T-34](../../taste.md#t-34)），实现全部位于 `packages/niceeval/src/lint/`。
静态分析复用仓库已依赖的 `oxc-parser`（`runner/source-normalization.ts`）与 `yaml`，不引入新第三方依赖。

## 模块与所有权

| 模块 | 职责 |
| --- | --- |
| `src/lint/catalog.ts` | 唯一规则元数据表（ID、默认严重度、品味引用、简介）与规则过滤校验 |
| `src/lint/ast-utils.ts` | AST 节点解包、字面量与常量表达式求值、链式调用展开等共享纯函数 |
| `src/lint/certain-errors.ts` | 供 `exp` [启动前检查](../experiments/cli/README.md#preflight)使用，只找必然 `errored` 的语句；`niceeval lint` 不调用它 |
| `src/lint/suppressions.ts` | 从 `oxc-parser` 返回的注释节点解析行级与文件级抑制指令 |
| `src/lint/ast-rules.ts` | 纯函数单文件 AST 检查器，针对 Eval、Eval Group、Experiment、配置与本地适配器产出诊断 |
| `src/lint/eval-body.ts` | 定位 `defineEval` / `defineScoreEval` 里直接写出的 `test(t)`，供逐个 Eval 的规则共用 |
| `src/lint/answer-in-prompt.ts` | 把每次发送的静态题面与同一轮回复的检查对应起来，找出题面已满足的预期 |
| `src/lint/long-send-prompt.ts` | 按词密度统计 `send()` 静态题面的等效词单位，提醒超过 15 单位（约 15 英文词或 30 个中文字）的题面 |
| `src/lint/non-inline-prompt.ts` | 检测 `send()` 引用外部导入 prompts 字典或本文件顶层多行/长常量，豁免加载器、fanout 行与复用的极短共享常量 |
| `src/lint/dynamic-agent-judge-instructions.ts` | 检测 `defineJudgeAgent(...)` 构造时向 `instructions` 插值或拼接动态值，以及调用 `reviewer(target, { instructions })` 传入不支持的选项 |
| `src/lint/observed-subjects.ts` | 解析 `.check()`、`.require()`、`.score()` 与 `defineScoreMatch`，找出布尔折叠、布尔数组比例折叠及顶层静态期望数组 |
| `src/lint/missing-checks.ts` | 找出不登记任何 Assertion、也没有把 `t` 或 Turn 交给其它代码的 `test(t)` |
| `src/lint/duplicate-labels.ts` | 按 group 路径与静态 label 找重复检查，排除不会同时执行的分支 |
| `src/lint/setup-steps.ts` | 去掉 heredoc、引号与注释后，数出准备脚本里的慢步骤 |
| `src/lint/wrapped-definitions.ts` | 纯静态检查包装定义的工厂函数（按声明模块与函数名合并）与单文件打包多道显式 Eval |
| `src/lint/duplicates.ts` | 纯静态 AST 重复 Experiment 检测器，规范化相对导入与元数据后计算路径无关摘要 |
| `src/lint/cross-file.ts` | 纯静态跨文件检查器，覆盖混型选择、超时截断与局部覆盖适配器下的 `judge(..., { evidence })` |
| `src/lint/compose.ts` | Docker Compose YAML 静态检查器，检验 `dockerComposeSandbox({ file })` 引用的编排文件 |
| `src/lint/host/index.ts` | 闭合的 `lintHost.lint()` Effect 操作：定位评估根目录、一次解析源码并编排全部静态检查 |
| `src/lint/public.ts` | `niceeval/lint` 公开编程入口：封装 `lintProject()` Promise API 并转导出 `LINT_RULES`、`LINT_RULE_IDS`、`LintError` 与诊断类型 |
| `src/lint/cli/contribution.ts` | `niceeval lint` 命令 schema、帮助文本、人读与 JSON 呈现及退出码判定 |

## 数据流

```mermaid
flowchart LR
  Argv["argv"] --> Cli["lint/cli/contribution.ts"]
  Api["niceeval/lint"] --> Pub["lint/public.ts"]
  Cli --> Host["lint/host/index.ts"]
  Pub --> Host
  Host --> Root["定位评估根目录与目标文件"]
  Root --> Parse["oxc-parser 单次解析 + 抑制索引"]
  Parse --> AstRules["ast-rules.ts 单文件规则"]
  Parse --> Dup["duplicates.ts 静态重复实验"]
  Parse --> Cross["cross-file.ts 跨文件规则"]
  Parse --> Wrapped["wrapped-definitions.ts 工厂函数"]
  Parse --> Compose["compose.ts Compose YAML 规则"]
  AstRules --> Merge["合并并按 file/line/column/ruleId 排序"]
  Dup --> Merge
  Cross --> Merge
  Wrapped --> Merge
  Compose --> Merge
  Merge --> Out["Human 或 --json 输出 + 退出码"]
```

## 不变量

1. **全链路纯静态、零代码执行**：所有单文件、跨文件与重复实验检查均基于 `oxc-parser` AST 与 `yaml` AST 完成，从不动态导入用户模块、不访问网络、不写临时文件。
2. **绝不静默吞错（[T-9](../../taste.md#t-9)）**：目录或文件读取失败直接返回 `LintError`；单文件语法错误产出 `lint/parse-error`（`error` 级诊断），不以空列表伪装检查通过。
3. **嵌套工作区与 `stopAtCase` 对齐**：当 `cwd` 顶层无 `experiments/` 与直接 Eval 入口但存在 `evals/niceeval.config.ts` 时，评估根目录切换为 `evals/`，输出路径仍相对原始 `cwd`；进入含 `eval.ts` / `eval.tsx` 的题目目录后停止向下遍历，跳过全部点目录、`node_modules`、`dist` 与无默认导出的 `experiments/` 辅助文件。
4. **单次解析复用**：Host 对每个发现的 TypeScript 文件只调用一次 `parseSource`（传入绝对路径以准确判定模块模式），再把同一份 AST 与抑制索引共享给单文件、重复实验、跨文件与 Compose 引用分析。
5. **输出稳定可复现**：诊断固定按 `(file, line, column, ruleId)` 字典序与数值升序排列，`filesScanned`、`rulesRun` 与 `summary` 在同一输入下逐字节确定。

## 失败阶段

| 阶段 | 失败类型 | 表现 |
| --- | --- | --- |
| 参数解析 | 未知选项或未知 `--rule` | 读取任何文件前以退出码 `1` 报错并给出明确说明 |
| 文件选择 | 显式 `<target>` 未命中任何入口或目录不可读 | 返回 `LintError` 并以退出码 `1` 结束 |
| 语法解析 | 单个入口文件存在 TypeScript / JavaScript 语法错误 | 产出 `lint/parse-error`（`error` 诊断），继续检查其余文件 |
| Compose 读取 | 引用到的 Compose 文件遇到非缺失类文件系统错误 | 返回 `LintError` 并以退出码 `1` 结束 |

## 关键依赖

- `oxc-parser@0.158.0`：通过 `src/runner/source-normalization.ts` 的 `parseSource`、`normalizedSourceParts`、`walkSyntax`、`syntaxNode` 与 `sourcePosition` 统一访问原生绑定。
- `yaml`：通过 `parseDocument` 与 `LineCounter` 解析 `dockerComposeSandbox({ file })` 引用的编排文件并定位行列号。
- `effect`：Host 与 CLI 边界使用 `Effect` 与 `Data.TaggedError`；AST 遍历、规则判定、跨文件分析、抑制过滤与排序全部保持普通纯函数。
