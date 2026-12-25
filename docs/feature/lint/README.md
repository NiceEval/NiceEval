# 静态品味检查

`niceeval lint` 在创建 Sandbox 与调用模型之前，静态检查项目里的 [Eval](../../concepts.md#eval) 与 [Experiment](../../concepts.md#experiment) 定义。
它把 [NiceEval 品味](../../taste.md) 中可静态判定的缺陷与反模式提前到保存文件之后，避免整批运行跑完才发现悬空检查、漏 `await` 或重复实验（[T-13](../../taste.md#t-13)、[T-23](../../taste.md#t-23)）。

## 面向谁

- 编写与审阅 Eval、Experiment 的作者，希望在运行前发现断言缺陷与品味偏差。
- 在 CI 里校验评估源码质量、防止重复实验浪费额度的维护者。
- 自动生成或重构评估用例的 Coding Agent，需要确定、可机读的修复定位（[T-21](../../taste.md#t-21)）。

## 能做什么

- **断言缺陷检查**：发现漏 `await` 的 `.require()` / `.orStop()`、Score Eval 中未设 `.gate()` 的 `.orStop()`、布尔常量假断言、用量缺失补零等确定错误（[T-9](../../taste.md#t-9)、[T-23](../../taste.md#t-23)）。
- **品味反模式提示**：发现 Score Eval 悬空检查、手算 `.filter().length`、复读 `.succeeded().label()`、工厂壳包定义、静态表格循环登记断言、手写 `waiting` 对话分支、在二元 Judge 里写 `Y/N` 协议词、手写墙钟计时与 `git status` / `git diff` 命令检查（[T-17](../../taste.md#t-17)、[T-26](../../taste.md#t-26)、[T-35](../../taste.md#t-35)、[T-36](../../taste.md#t-36)、[T-37](../../taste.md#t-37)、[T-39](../../taste.md#t-39)）。
- **重复 Experiment 检查**：在不启动 Sandbox、不调用模型的前提下，识别解析后执行配置与选中 Eval 集合完全相同的不同 Experiment（[T-7](../../taste.md#t-7)、[T-13](../../taste.md#t-13)）。
- **精准行级抑制**：通过源码注释 `// niceeval-lint-disable-next-line <rule-id>` 或 `// niceeval-lint-disable-file <rule-id>` 显式说明例外。

## 快速开始

在包含 `evals/` 或 `experiments/` 的项目根目录运行：

```sh
niceeval lint
```

存在诊断时，命令按文件、行号、列号与规则 ID 排序输出错误、警告与改写建议。
存在 `error` 时以状态码 `1` 退出；只有 `warning` 时默认以 `0` 退出，传入 `--strict` 后同样以 `1` 退出。
传入 `--json` 可获得单条结构化 JSON 文档，供脚本或 Coding Agent 消费。

## 与 `niceeval check` 的边界

| 命令 | 职责 | 典型输入 |
| --- | --- | --- |
| `niceeval check` | 发现并求值配置、校验 Sandbox template 唯一性与运行前 link | Experiment / Eval 选择器 |
| `niceeval lint` | 静态语法树检查 Eval / Experiment 写法与品味，并检测重复 Experiment 配置 | 可选路径或前缀、`--rule`、`--strict`、`--json` |

两者都只在准备与运行之前工作，不创建 Sandbox、不建立 Run，也不写入 Record。

## 范围与不做什么

- 不替代 TypeScript 类型检查（`tsc --noEmit`）或 Oxlint 通用语法规则。
- 不修改源文件，不提供自动改写。
- 不连接网络、不启动 Sandbox、不调用被测 Agent 或 Judge。

## 性质

### 静态缺陷与品味规则确定性 {#static-rules-determinism}

观察 `niceeval lint --json` 的输出与退出码。
对同一组 Eval 与 Experiment 源码反复运行，返回完全一致、按 `(file, line, column, ruleId)` 排序的诊断集合；`error` 始终退出 `1`，无 `error` 且有 `warning` 时默认退出 `0`、`--strict` 退出 `1`。
行级与文件级抑制注释只消除被点名规则在对应位置的诊断，不隐藏其它行或其它规则。
动作包括构造含各规则正反例、抑制注释与 `--rule` 过滤的临时项目并经公开 CLI 执行。

### 跨文件重复实验识别 {#duplicate-experiment-detection}

观察 `niceeval lint --json` 对多 Experiment 项目的 `experiment/duplicate-config` 诊断。
两个不同 Experiment 在忽略 `displayName`、`description` 与 `labels` 后具有相同的执行配置、选中 Eval 集合与 `attempts` 时必报重复；模型、flags、Sandbox layer、执行代码或选中 Eval 任一不同时不得误报。
动作包括生成配对相同与仅单字段不同的 Experiment 集合并经公开 CLI 执行。

### 零副作用只读执行 {#read-only-execution}

观察运行 `niceeval lint` 前后的项目目录、`.niceeval/` 与 stderr。
命令不创建 `.niceeval/` 目录或 Record，不调用任何 Sandbox Provider 或网络，且在传入未知选项或未知 `--rule` 时于扫描前失败。
动作包括在空项目、无配置文件项目与非法参数上调用公开 CLI。

## 入口

- [CLI](cli.md) —— 参数、规则清单、人读与 `--json` 输出、退出码与抑制注释语法。
- [Architecture](architecture.md) —— 模块边界、AST 分析流、抑制解析与重复 Experiment 判定。
