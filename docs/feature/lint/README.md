# 静态品味检查

`niceeval lint` 在创建 Sandbox 与调用模型之前，静态检查项目里的 [Eval](../../concepts.md#eval)、[Experiment](../../concepts.md#experiment)、配置与本地适配器源码。
它把 [NiceEval 品味](../../taste.md) 中可静态判定的缺陷与反模式提前到保存文件之后，避免整批运行跑完才发现配置冲突、断言悬空或泄题风险（[T-13](../../taste.md#t-13)、[T-23](../../taste.md#t-23)）。

## 面向谁

- 编写与审阅 Eval、Experiment 与本地适配器的作者，希望在运行前发现断言缺陷与品味偏差。
- 在 CI 里校验评估源码质量、防止重复实验或 Compose 泄题的维护者。
- 自动生成或重构评估用例的 Coding Agent，需要确定、可机读的修复定位（[T-21](../../taste.md#t-21)）。

## 能做什么

- **断言缺陷检查**：发现漏 `await` 的 `.require()`、误 `await` 同步断言链、Score Eval 中未声明用途的检查、非计分题调用 `.score()`、`mapValue(..., isDefined())`、常量假断言、布尔折叠与布尔数组比例分、以及用量缺失补零等确定错误（[T-9](../../taste.md#t-9)、[T-23](../../taste.md#t-23)）。
- **无效检查提示**：发现没有任何检查的 Eval、照抄题面就能通过的回复检查，以及结果里分不开的重复 label（[T-12](../../taste.md#t-12)、[T-13](../../taste.md#t-13)、[T-27](../../taste.md#t-27)）。
- **配置与安全检查**：发现 `niceeval.config.ts` 中的顶层 `loadEnvFile()`、硬编码远端上报地址、自定义 `baseUrl` 缺少 `contextWindow`、源码硬编码 `sandboxCache: { before: "bypass" }`、向提示词或文件写入插值敏感环境变量，以及 Docker Compose 固定容器名、端口冲突与根挂载泄题（[T-5](../../taste.md#t-5)、[T-10](../../taste.md#t-10)、[T-13](../../taste.md#t-13)）。
- **品味反模式提示**：发现条件登记、动态权重或标签、缺失证据强转、截断或预筛裁判材料、手写 `waiting` 循环与 `Y/N` 协议词。也覆盖手写计时、`git diff` 命令、`defineJudgeAgent` 动态 `instructions` 与调用点非法 `instructions`、过长或非内联 `send()` 题面、单文件多 Eval 与隐藏断言（[T-17](../../taste.md#t-17)、[T-26](../../taste.md#t-26)、[T-27](../../taste.md#t-27)、[T-35](../../taste.md#t-35)、[T-38](../../taste.md#t-38)、[T-39](../../taste.md#t-39)）。
- **观测对象提示**：发现先把比较存进局部常量再配 `equals(true/false)`、把多项不变量折成布尔数组或 `defineScoreMatch` / `t.score()` 比例分，以及把顶层静态期望数组当作 `.check()` 对象的写法（[T-9](../../taste.md#t-9)）。
- **准备步骤提示**：发现把多个慢步骤写在一段脚本里的 Sandbox 准备，它们无法分别缓存，也看不出是哪一步失败（[T-36](../../taste.md#t-36)）。
- **跨文件静态检查**：纯静态比对重复 Experiment、检测混用通过制与计分制的 Eval Group 或 Experiment、发现 Experiment `timeoutMs` 截断 Eval 超时，以及检查局部覆盖适配器上的 `judge(..., { evidence })`（[T-7](../../taste.md#t-7)、[T-9](../../taste.md#t-9)、[T-13](../../taste.md#t-13)）。
- **精准行级抑制**：通过源码注释 `// niceeval-lint-disable-next-line <rule-id>` 或 `// niceeval-lint-disable-file <rule-id>` 显式说明例外，Compose YAML 支持 `#` 注释。

## 快速开始

在项目根目录（或包含嵌套 `evals/niceeval.config.ts` 的宿主仓库根目录）运行：

```sh
niceeval lint
```

存在诊断时，命令按文件、行号、列号与规则 ID 排序输出错误、警告与改写建议。
存在 `error` 时以状态码 `1` 退出；只有 `warning` 时默认以 `0` 退出，传入 `--strict` 后同样以 `1` 退出。
传入 `--json` 可获得单条结构化 JSON 文档，供脚本或 Coding Agent 消费。

## 编程入口：`niceeval/lint` {#programmatic-api}

在 CI 脚本、元评测或测试工具中需要无子进程调用静态检查时，直接从 `niceeval/lint` 导入 `lintProject`：

```ts
import { lintProject, LINT_RULES, LINT_RULE_IDS, LintError } from "niceeval/lint";

const result = await lintProject({ cwd: process.cwd(), targets: ["evals/"] });
```

`lintProject(options)` 接受 `{ cwd, targets?, rules? }`，返回结构化 `LintResult`（含 `filesScanned`、`rulesRun`、`summary`、`diagnostics`）。
传入未知规则、未命中目标或遇到文件系统错误时，Promise 以带结构化 `code` 的 `LintError` 拒绝。
入口同时导出规则清单 `LINT_RULES`、`LINT_RULE_IDS` 以及全部结果与诊断类型。

## 与 `niceeval exp --dry=check` 的边界

| 命令 | 职责 | 典型输入 |
| --- | --- | --- |
| `niceeval exp --dry=check` | 发现并求值配置、校验 Sandbox template 唯一性与运行前 link | Experiment / Eval 选择器 |
| `niceeval lint` | 纯静态检查 Eval、Experiment、配置、本地适配器与 Compose YAML 写法及跨文件约束 | 可选路径或前缀、`--rule`、`--strict`、`--json` |

`exp` 的[启动前检查](../experiments/cli/README.md#preflight)复用两条断言规则，但只拦下必然 `errored` 的写法；其余问题仍由 `lint` 报告。
两者都只在准备与运行之前工作，不创建 Sandbox、不建立 Run，也不写入 Record。

## 范围与不做什么

- 不替代 TypeScript 类型检查（`tsc --noEmit`）或 Oxlint 通用语法规则。
- 不修改源文件，不提供自动改写。
- 不动态执行用户模块，不连接网络，不启动 Sandbox，不调用被测 Agent 或 Judge。

## 性质

### 静态缺陷与品味规则确定性 {#static-rules-determinism}

观察 `niceeval lint --json` 的输出与退出码。
对同一组 Eval、Experiment、配置与适配器源码反复运行，返回完全一致、按 `(file, line, column, ruleId)` 排序的诊断集合；`error` 始终退出 `1`，无 `error` 且有 `warning` 时默认退出 `0`、`--strict` 退出 `1`。
行级与文件级抑制注释只消除被点名规则在对应位置的诊断，不隐藏其它行或其它规则。
动作包括构造含各规则正反例、抑制注释与 `--rule` 过滤的临时项目并经公开 CLI 执行。

### 跨文件重复实验识别 {#duplicate-experiment-detection}

观察 `niceeval lint --json` 对多 Experiment 项目的 `experiment/duplicate-config` 诊断。
在不动态导入任何用户模块的前提下，两个不同 Experiment 在规范化相对导入与 URL 路径并忽略 `displayName`、`description`、`labels`、`suite`、`track` 与 `export const id` 后具有相同可执行 AST 时必报重复；任意执行配置不同时不得误报。
动作包括生成配对相同、仅元数据不同、含顶层副作用模块与仅单字段不同的 Experiment 集合并经公开 CLI 执行。

### 嵌套目录、跨文件关系与 Compose 检查 {#cross-file-and-compose-checks}

观察 `niceeval lint --json` 对嵌套 `evals/niceeval.config.ts` 项目、Eval Group、超时配置、适配器覆盖度与 Compose YAML 的诊断。
嵌套工程自动将评估根目录定位到 `evals/` 并保持输出路径相对原始 `cwd`；跨文件规则识别混型、超时截断与局部覆盖下的 `judge(..., { evidence })`；Compose 规则识别固定容器名、根挂载泄题与固定宿主端口。
动作包括构造嵌套工作区、含 `docker-compose.yaml` 与多文件关系的临时项目并经公开 CLI 执行。

### 零副作用只读执行 {#read-only-execution}

观察运行 `niceeval lint` 前后的项目目录、`.niceeval/` 与 stderr。
命令不执行用户模块，不创建 `.niceeval/` 目录或 Record，不访问网络，且在传入未知选项或未知 `--rule` 时于扫描前失败。
动作包括在空项目、含顶层抛错模块的工程与非法参数上调用公开 CLI。

## 入口

- [CLI](cli.md) —— 参数、规则清单、人读与 `--json` 输出、退出码与抑制注释语法。
- [Architecture](architecture.md) —— 模块边界、纯静态分析流、嵌套目录定位与跨文件判定。
