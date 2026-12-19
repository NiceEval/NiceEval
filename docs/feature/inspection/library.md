# Inspection Library

在 Node.js 中，用 `niceeval/inspection/host` 的 `withInspectionQuery` 从 Record 读取固定 Inspection operation。
协议的 Schema、请求解码与结果类型由 `niceeval/inspection` 提供，浏览器也可使用该协议入口。

## 单个读取作用域

```ts
import type { InspectionQuery } from "niceeval/inspection";

declare function withInspectionQuery<A>(
  input: { readonly cwd: string; readonly recordPath?: string },
  read: (query: InspectionQuery) => A | Promise<A>,
): Promise<A>;
```

`cwd` 指向项目目录。省略 `recordPath` 时读取项目 Record，指定时按 CLI `--record` 的规则读取外部 Record。
查询对象通过 `inspect(operation)` 执行固定 operation，返回对应的成功 document。失败时 Promise 拒绝。

一次调用固定一个 `PublicationCutoff`。Host 在回调返回或失败后释放 reader。
回调必须等待自己发起的查询完成。作用域外调用已取得的 query 会拒绝。
每次调用拥有独立 reader，当前项目目标仍通过 CLI 或 View 读取。

## Attempt 安装事实 {#attempt-install-facts}

`query.inspect({ kind: "attempt.get", locator })` 在结果的 `attempt.agentInstall` 字段返回已封存的 Agent 安装事实。
其身份由 Agent 名、精确版本和安装修订组成。修复成功时，`probeMissReason` 说明为何需要修复。
`repairFailureReason` 适用于就地修复失败后重装成功的情况，即使该原因与 `probeMissReason` 相同也保留。

```ts
type AgentIdentity = { readonly agent: string; readonly version: string; readonly revision: string };
type AgentInstallFact =
  | { readonly outcome: "hit"; readonly identity: AgentIdentity }
  | { readonly outcome: "repaired"; readonly identity: AgentIdentity; readonly probeMissReason: string }
  | {
      readonly outcome: "installed";
      readonly identity: AgentIdentity;
      readonly probeMissReason: string;
      readonly repairFailureReason?: string;
    };
type AgentInstallRead =
  | { readonly state: "available"; readonly value: readonly AgentInstallFact[] }
  | { readonly state: "unavailable"; readonly reason: "not-recorded" | "invalid" };
```

`not-recorded` 表示 Record 缺少该 attachment。无法解码已保存的 attachment 时返回 `invalid`。
封存规则见 [Attempt 安装事实](../adapters/architecture/agent-install.md#attempt-install-facts)。

## 选择记录

`query.inspect` 的 `run.list`、`overview.get`、`experiment.get` 和 `experiments.assertions` 默认按每个 Experiment 最新一次 Run 读取。
显式传入 `includeHistory: true` 时，列表返回全部 Run，汇总按位置合并所选历史计划。
`overview.get` 的非空 `runIds` 始终只选择指定的 Run。精确 Run 与 Attempt 仍可直接读取。

`project.get` 默认只返回当前声明对应的可用成绩与缺口。传入 `includeHistory: true` 后附带旧位置和缺口的历史参照，当前指标保持不变。

## 续读

Library 与 `show --json` 使用相同的 operation 和 continuation。
在 source、cutoff 和请求一致时，可把 CLI 返回的 token 交给 Library，也可将 Library 的 token 交给 CLI。
将每页 token 原样放入下一次 `inspect` 请求。遇到 `restart-required` 时，从第一页重新开始。

工具命令预览超限时，`argv.evidenceId` 指向已封存的逻辑 argv。较长的 tool-call 详情也在 `command.content` 返回该证据身份与长度。
用 `attempt.trace.detail` 的 `execution-evidence` selector 读取这个身份。下一页的 `offset` 使用上一页的 `nextOffset`。
将各页 `base64` 解码并按顺序拼接后，再按 UTF-8 JSON 解码 executable、args 与归一方式。

```ts
import { withInspectionQuery } from "niceeval/inspection/host";

const runIds = await withInspectionQuery({ cwd: process.cwd() }, async (query) => {
  const ids: string[] = [];
  let continuation: string | undefined;
  do {
    const page = await query.inspect({
      kind: "run.list",
      ...(continuation === undefined ? {} : { continuation }),
    });
    ids.push(...page.runs.map(({ runId }) => runId));
    continuation = page.continuation;
  } while (continuation !== undefined);
  return ids;
});
```

## 高层只读读取与公开脱敏 {#high-level-reader}

外部站点与 CI 脚本通过 `niceeval/inspection/host` 的 `withInspectionReader` 在同一 `PublicationCutoff` 读取 Run 摘要、Experiment 快照、Eval 展示信息与 Attempt 详情。

```ts
import { withInspectionReader, collectEnvRedactionSecrets } from "niceeval/inspection/host";

const runs = await withInspectionReader(
  {
    cwd: process.cwd(),
    recordPath: "data/benchmark.sqlite",
    redaction: { secrets: collectEnvRedactionSecrets({ envFile: ".env" }) },
  },
  async (reader) => {
    const list = await reader.listRuns({ experimentPrefix: "skill-ab" });
    const snapshot = await reader.readExperimentSnapshot("skill-ab/codex-astra-with-skill");
    const history = await reader.listRuns({ experimentPrefix: "skill-ab", includeHistory: true });
    return { list, snapshot, history };
  },
);
```

### 默认读取范围

同一个 Experiment 重跑后，`listRuns()` 默认只列出最新一次 Run。
按 `startedAt` 选择，时间相同再按 `runId` 排序确定唯一结果。
先选择最新 Run，再应用状态、标签和 ID 等筛选。最新 Run 不匹配时，旧 Run 不能补位。
`listRuns({ includeHistory: true })` 显式列出匹配的全部 Run。

`readExperimentSnapshot(experimentId)` 只使用该次 Run 的计划、展示信息和已发布结果。
删题、拆题、减少尝试次数或只重跑部分题目后，旧位置不再进入默认快照，缺失的位置也不从旧 Run 补分。
本次明确沿用的 Attempt 仍保留 `originRunId` 和 `locator`。导出文件为还原这些引用而附带的 Run 不会因此再次上榜。
需要按位置汇总历史时，显式传入第二个参数 `{ includeHistory: true }`。这种汇总可包含已经移除的题目。

Record 只能证明已记录的计划。读取可移植文件不加载项目代码，无法发现导出后尚未运行的源码改动。
核对本地项目的最新声明与可沿用结果使用 [当前项目结果](cli.md)，由 `project.get` 判断。

### 读取方法

- `listRuns(filter?)`：按 `experimentPrefix`、`experimentIds`、`runIds`、`labels` 或 `states` 筛选 Run，返回包含模型、`flags`、`labels`、覆盖度、Verdict 计数、分数（含 `rawEarned` 与 `zeroedByGateCount`）、费用、Token 用量与总耗时的 `InspectionRunHeader[]`。
- `readExperimentSnapshot(experimentId, options?)` 返回 `InspectionExperimentSnapshot`，包含每个 Eval 的 `description`、`tags` 以及每个位置的 `originRunId` 与 `@locator`。
- `readRunSnapshot(runId)` 按明确指定的 ID 读取一次 Run，包括历史 Run，返回该次封存的 Eval 展示信息与全部位置。
- `readAttemptDetail(locator, options?)`：一次汇总 `attempt.get`、`attempt.assertions`（展平 `rationale`、`citations` 与 `observedSummary`）、有界 `trace`、`timing`、默认跳过 lockfile 与构建缓存目录的有界 `diff`、`diagnostics` 与 `notes`。

快照中的 `evals[evalId].definitionDigest` 供跨 Experiment 核对同名题目。它摘要封存的 Eval 源码、依赖、受管数据和评分算法，排除 `experiments/` 下的实验声明及模型配置。缺少可读的身份清单时返回 `null`。比较成绩还应核对题目、尝试序号与各题满分。这个摘要不能替代执行前的复用判定。

配置 `redaction` 后，读取器在结果越过 SDK 边界前自动脱敏凭据模式、宿主机用户路径与显式密钥，并执行 fail-closed 泄漏检查；检测到任何未脱敏密钥时抛出 `PublicRedactionError`（`code: "unredacted-secret-detected"`）。
跨运行时协议入口 `niceeval/inspection` 同时导出纯脱敏函数 `redactPublicText`、`redactPublicValue`、`assertNoUnredactedSecrets`、`PublicRedactionError` 以及全部读取器返回类型，不依赖 Node.js。
