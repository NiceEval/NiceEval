# 静态品味检查 —— CLI 契约

`niceeval lint` 检查项目里的 Eval 与 Experiment 源码，按规则输出人读诊断或单条 JSON 文档。
命令只提供英语终端文案，不写入 `.niceeval/`，也不启动 Sandbox。

## 命令

```sh
niceeval lint [<target>...] [--rule <rule-id>...] [--strict] [--json]
niceeval lint --help
```

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `<target>...` | 位置参数（可选，可多个） | 相对 `cwd` 的文件路径或前缀；省略时扫描 `evals/` 与 `experiments/` 下的全部入口 |
| `--rule <rule-id>` | 字符串（可重复） | 仅运行指定规则；传入未知规则 ID 时在扫描前以退出码 `1` 报错并列出全部可用规则 |
| `--strict` | 布尔 | 将 `warning` 提升为非零退出码 `1` |
| `--json` | 布尔 | 向 stdout 输出单条结构化 JSON 文档，不输出终端样式或颜色 |
| `--help` / `-h` | 布尔 | 输出命令用法与全部内置规则清单，以退出码 `0` 结束 |

扫描范围固定为：

- `evals/` 下全部 `*.eval.ts`、`*.eval.tsx` 与 `eval.ts`；
- `experiments/` 下全部非 `.d.ts` 的 `.ts` 文件。

遍历时跳过 `node_modules`、`.git`、`.niceeval`、`dist` 与 `.next`。

## 内置规则

| 规则 ID | 默认严重度 | 品味依据 | 检查内容 |
| --- | --- | --- | --- |
| `assertion/unawaited-control` | `error` | [T-23](../../taste.md#t-23) | 独立语句调用 `t.require()`、`.require()` 或 `.orStop()` 却未 `await` |
| `assertion/score-eval-ungated-or-stop` | `error` | [T-23](../../taste.md#t-23) | `defineScoreEval` 中调用 `.orStop()` 但未链 `.gate()` |
| `assertion/score-eval-dangling-check` | `warning` | [T-23](../../taste.md#t-23) | `defineScoreEval` 中独立断言语句既无 `.score()` 也无 `.gate()`、`.require()`、`.orStop()` |
| `assertion/constant-check` | `error` | [T-9](../../taste.md#t-9) | `*.check(true, ...)` 或 `*.check(false, ...)` 直接检查布尔字面量 |
| `assertion/missing-data-zero-fallback` | `error` | [T-9](../../taste.md#t-9) | 对 `usage` / token / cost 字段使用 `?? 0` 或 `\|\| 0` 掩盖缺失数据 |
| `taste/manual-collection-count` | `warning` | [T-17](../../taste.md#t-17) | `*.check(expr.filter(...).length, ...)` 手算集合计数而非使用 `countWhere` |
| `taste/redundant-succeeded-label` | `warning` | [T-23](../../taste.md#t-23) | `*.succeeded()` 链上写复读方法名的 `.label()`（如 `"Turn 成功"`、`"succeeded"`） |
| `taste/wrapped-definition` | `warning` | [T-35](../../taste.md#t-35) | Eval 或 Experiment 入口的 `export default` 经自定义工厂函数包装，而非直接调用 `define*` |
| `taste/loop-registered-assertions` | `warning` | [T-37](../../taste.md#t-37) | 遍历静态字面量数组并在循环内登记断言或 Judge 检查 |
| `taste/manual-waiting-loop` | `warning` | [T-39](../../taste.md#t-39) | 在 Eval 内手写 `status === "waiting"` 分支或直接调用 `.respond()` |
| `taste/judge-protocol-in-rubric` | `warning` | [T-39](../../taste.md#t-39) | 二元 `*.judge()` 的 rubric 文本中嵌入 `Y/N` 或 `YES/NO` 协议指令 |
| `taste/manual-wall-clock-timing` | `warning` | [T-9](../../taste.md#t-9) | 在 Eval `test()` 内用 `Date.now()` 或 `performance.now()` 手写耗时计算 |
| `taste/manual-git-diff-check` | `warning` | [T-36](../../taste.md#t-36) | 在 Eval `test()` 内执行 `git status` 或 `git diff` 代替 `t.sandbox` 文件断言 |
| `experiment/duplicate-config` | `warning` | [T-13](../../taste.md#t-13) | 两个不同 Experiment 解析出相同的执行配置、选中 Eval 集合与 `attempts` |

## 抑制注释

规则诊断可通过标准注释按行或按文件抑制：

- `// niceeval-lint-disable-next-line`：抑制下一行全部规则。
- `// niceeval-lint-disable-next-line <rule-id> [<rule-id>...]`：仅抑制下一行指定规则（空格或逗号分隔）。
- `// niceeval-lint-disable-file` 或 `// niceeval-lint-disable-file <rule-id>...`：抑制整份文件的全部或指定规则。

注释只从真实语法注释节点读取，字符串字面量内的同名文本不生效。

## 输出

### 人读输出

无诊断时输出一行摘要，说明扫描文件数与规则数，例如：

```text
Lint clean: 18 files scanned, 14 rules checked, 0 errors, 0 warnings.
```

存在诊断时按文件分组显示每条诊断的位置、严重度、规则 ID、说明与修改建议，末尾给出汇总与退出说明（[T-41](../../taste.md#t-41)）：

```text
evals/dev/sample.eval.ts
  12:5  error    assertion/unawaited-control  .require() is not awaited.
                 Suggestion: Add await before this call so failure stops execution immediately.
  18:5  warning  taste/manual-collection-count  Avoid computing .filter(...).length inside .check().
                 Suggestion: Use countWhere(...) or filterWhere(...) from niceeval/expect.

Lint summary: 1 file scanned, 1 error, 1 warning.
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
      "suggestion": "Add await before this call so failure stops execution immediately.",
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

当单个文件存在语法错误无法由 `oxc-parser` 解析时，命令将该文件报告为 `lint/parse-error`（`error` 级诊断，带精确行列），并继续扫描其余文件，不因单个坏文件中断整批检查。
