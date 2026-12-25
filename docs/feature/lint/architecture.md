# 静态品味检查 —— 内部架构

`lint` 功能与目录名保持一致（[T-34](../../taste.md#t-34)），实现全部位于 `packages/niceeval/src/lint/`。
静态分析直接复用仓库已依赖的 `oxc-parser` 绑定（`runner/source-normalization.ts`），不引入新第三方依赖。

## 模块与所有权

| 模块 | 职责 |
| --- | --- |
| `src/lint/catalog.ts` | 唯一规则元数据表（ID、默认严重度、品味引用、简介）与规则过滤校验 |
| `src/lint/suppressions.ts` | 从 `oxc-parser` 返回的注释节点解析行级与文件级抑制指令 |
| `src/lint/ast-rules.ts` | 纯函数单文件 AST 检查器，针对 Eval 与 Experiment 源码产出确定性诊断 |
| `src/lint/duplicates.ts` | 跨 Experiment 重复配置检测，复用发现结果与规范化 AST 计算路径无关签名 |
| `src/lint/host/index.ts` | 闭合的 `lintHost.lint()` Effect 操作：发现目标文件、执行静态与跨文件规则、汇总结果 |
| `src/lint/cli/contribution.ts` | `niceeval lint` 命令 schema、帮助文本、人读与 JSON 呈现及退出码判定 |

## 数据流

```mermaid
flowchart LR
  Argv["argv"] --> Cli["lint/cli/contribution.ts"]
  Cli --> Host["lint/host/index.ts"]
  Host --> Walk["发现 evals/ 与 experiments/ 文件"]
  Walk --> Parse["oxc-parser parseSource()"]
  Parse --> Suppress["suppressions.ts 解析注释抑制"]
  Parse --> AstRules["ast-rules.ts 单文件规则"]
  AstRules --> Filter["应用抑制与 --rule 过滤"]
  Suppress --> Filter
  Host --> Dup["duplicates.ts 跨 Experiment 对比"]
  Dup --> Merge["合并并按 file/line/column/ruleId 排序"]
  Filter --> Merge
  Merge --> Out["Human 或 --json 输出 + 退出码"]
```

## 不变量

1. **纯静态优先，局部失败不阻断全局**：单文件 AST 规则不 import 用户模块、不读取 `.env`、不执行任意代码。即使 `niceeval.config.ts` 缺失或某个模块运行期抛错，AST 规则仍完整产出结果。
2. **重复实验判定路径无关且无副作用**：`experiment/duplicate-config` 在不创建 Sandbox、不访问网络的前提下执行发现与配置比较。签名包含 adapter 身份、model、reasoningEffort、flags、attempts、earlyExit、sandboxReuse、Sandbox layer 身份、共享状态键、选中 Eval ID 排序集，以及排除 `displayName` / `description` / `labels` / `id` 且相对导入路径按项目根规范化后的执行源码摘要。
3. **跨文件检查可优雅退让**：当目标参数只选中 Eval 文件、或 `experiments/` 少于两个有效文件、或项目配置无法求值时，跳过跨文件重复检查而不覆盖单文件 AST 诊断。
4. **抑制注释来自语法注释**：`parseSource` 提供的 `comments` 带有精确 UTF-16 范围，抑制解析据此映射行号，不通过全文正则匹配源码。
5. **输出稳定可复现**：诊断固定按 `(file, line, column, ruleId)` 字典序与数值升序排列，`filesScanned`、`rulesRun` 与 `summary` 在同一输入下逐字节确定。

## 失败阶段

| 阶段 | 失败类型 | 表现 |
| --- | --- | --- |
| 参数解析 | 未知选项或未知 `--rule` | 读取任何文件前以退出码 `1` 报错并给出明确说明 |
| 文件选择 | 显式 `<target>` 未命中任何入口或目录不可读 | 返回 `LintError` 并以退出码 `1` 结束 |
| 语法解析 | 单个入口文件存在 TypeScript / JavaScript 语法错误 | 产出 `lint/parse-error`（`error` 诊断），继续检查其余文件 |
| 跨文件实验发现 | `experiments/` 顶层导入失败或缺少依赖 | 不覆盖既有 AST 诊断；仅当显式只运行 `--rule experiment/duplicate-config` 时返回发现错误 |

## 关键依赖

- `oxc-parser@0.158.0`：通过 `src/runner/source-normalization.ts` 的 `parseSource`、`walkSyntax`、`syntaxNode` 与 `sourcePosition` 统一访问原生绑定。
- `effect`：Host 与 CLI 边界使用 `Effect` 与 `Data.TaggedError`；AST 遍历、规则判定、抑制过滤与排序全部保持普通纯函数。
